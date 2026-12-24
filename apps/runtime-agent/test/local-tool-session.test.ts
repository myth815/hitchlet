import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolPackActivation } from "@hitchlet/contracts";
import {
  RuntimeToolPackKind,
  type RuntimeToolPackAction,
} from "@hitchlet/contracts/internal";
import { afterEach, expect, it, vi } from "vitest";
import {
  currentCommandDeadlineMs,
  withCommandDeadline,
} from "../src/command-exec.js";
import {
  clearStagedToolEntries,
  createLocalToolServer,
} from "../src/local-tool-session.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    access: async (path: string, mode?: number) => {
      if (!path.startsWith("/proc/")) await fs.access(path, mode);
    },
    readdir: async (path: string, options?: { withFileTypes: true }) =>
      path === "/proc"
        ? []
        : options
          ? fs.readdir(path, options)
          : fs.readdir(path),
    readlink: async (path: string) =>
      path === "/proc/123/ns/pid" ? "pid:[123]" : fs.readlink(path),
  };
});

import { withCommandDeadline } from "../src/command-exec.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true });
});

async function fixture(
  created: boolean,
  oci = false,
  required = true,
  cache?: Pick<
    Parameters<typeof createLocalToolServer>[1],
    "pinImage" | "loadActivation"
  >,
) {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "hitchlet-tool-session-"),
  );
  roots.push(root);
  const bin = join(root, ".hitchlet", "bin");
  const activation: ToolPackActivation = {
    schemaVersion: 1,
    defaultCommand: "sample",
    commands: {
      sample: { path: "bin/primary", probe: ["--version"] },
      secondary: { path: "bin/secondary", probe: ["check"] },
    },
  };
  if (oci) {
    const staged = join(root, "sample@1.0.0", "bin");
    await mkdir(staged, { recursive: true });
    for (const name of ["primary", "secondary"])
      await writeFile(join(staged, name), "", { mode: 0o755 });
  }
  const digest = "sha256:" + "b".repeat(64);
  const scope = {
    installationId: "fixture",
    runtimeIdentityId: "runtime",
    nativeEngineId: "engine",
    allocationId: "allocation",
    generation: 1,
    containerId: "a".repeat(64),
  };
  const execute = vi.fn(async (action: RuntimeToolPackAction) => {
    if (action.kind === RuntimeToolPackKind.Detach) return action;
    if (action.kind !== RuntimeToolPackKind.Attach)
      throw new Error("Unexpected action in the tool session fixture");
    return {
      ...action,
      created,
      mount: {
        id: "4",
        device: "7:1",
        source: "/dev/loop1",
        target: "/opt/hitchlet-tools/sample@1.0.0",
        filesystem: "ext4" as const,
        readOnly: true as const,
      },
    };
  });
  const probe = vi.fn(async (_container: string, _program: string) => {});
  const workload = { pid: 123, startedAt: "start" };
  const verify = vi.fn().mockResolvedValue(true);
  const server = createLocalToolServer(
    { execute },
    {
      scope,
      packages: {
        sample: {
          defaultVersion: "1.0.0",
          releases: [
            {
              version: "1.0.0",
              digest,
              ...(oci
                ? {
                    source: {
                      repository: "fixture/sample",
                      manifestDigest: "sha256:" + "a".repeat(64),
                    },
                  }
                : {
                    commands: { sample: "primary", secondary: "secondary" },
                    probe: { primary: ["--version"], secondary: ["check"] },
                  }),
            },
          ],
        },
      },
      prepareImage: vi.fn(),
      loadActivation: async () => activation,
      ...cache,
      bin,
      root,
      inspect: async () => ({ ...workload }),
      probe,
      startup: {
        required: required ? ["sample@1.0.0"] : [],
        confirm: vi.fn(),
        verify,
      },
    },
  );
  return {
    bin,
    execute,
    mount: () =>
      server.mountForLease("sample", {
        containerId: scope.containerId,
        digest,
        requestId: "3d897482-f84a-4af4-8b11-c696cb904383",
      }),
    probe,
    server,
    workload,
    ready: async () => (await server.startupReady(scope.containerId)) !== null,
    verify,
  };
}

it("pins the disk across OCI lookup, attachment, and failure cleanup", async () => {
  const unpin = vi.fn();
  const pinImage = vi.fn(async () => unpin);
  const loadActivation = vi.fn(async () => {
    expect(pinImage).toHaveBeenCalledOnce();
    expect(unpin).not.toHaveBeenCalled();
    return {
      schemaVersion: 1 as const,
      defaultCommand: "sample",
      commands: { sample: { path: "bin/primary", probe: ["--version"] } },
    };
  });
  const session = await fixture(true, true, true, { pinImage, loadActivation });
  session.probe.mockImplementationOnce(async () => {
    expect(unpin).not.toHaveBeenCalled();
    throw new Error("Probe failed");
  });
  await expect(session.mount()).rejects.toThrow("tool_execution_unconfirmed");
  expect(session.execute.mock.calls.map(([action]) => action.kind)).toEqual([
    RuntimeToolPackKind.Attach,
    RuntimeToolPackKind.Detach,
  ]);
  expect(unpin).toHaveBeenCalledOnce();
});

it("returns the immutable startup release after verifying its declared commands", async () => {
  const session = await fixture(true, true);
  await session.mount();
  expect(await session.server.startupReady("a".repeat(64))).toEqual([
    {
      toolId: "sample",
      version: "1.0.0",
      digest: "sha256:" + "b".repeat(64),
      manifestDigest: "sha256:" + "a".repeat(64),
    },
  ]);
});

it.each([
  "secondary",
  "secondary@1.0.0",
  "../views/sample@1.0.0/bin/secondary",
])(
  "withdraws startup readiness when the %s entry is missing",
  async (entry) => {
    const session = await fixture(false);
    await session.mount();
    expect(await session.ready()).toBe(true);
    session.verify.mockClear();
    await unlink(join(session.bin, entry));
    expect(await session.ready()).toBe(false);
    expect(session.verify).not.toHaveBeenCalled();
  },
);

it("replays a verified mount without rerunning its probes", async () => {
  const session = await fixture(false, true);
  await session.mount();
  expect(session.probe).toHaveBeenCalledTimes(2);
  session.probe.mockRejectedValue(new Error("probe has changed"));
  await expect(session.mount()).resolves.toMatchObject({
    mount: { readOnly: true },
  });
  expect(session.probe).toHaveBeenCalledTimes(2);
  expect(await session.ready()).toBe(true);
});

it("rechecks probes when the same container starts a different workload", async () => {
  const session = await fixture(false, true);
  await session.mount();
  session.workload.pid = 456;
  session.workload.startedAt = "restarted";
  session.probe.mockRejectedValueOnce(
    new Error("new workload cannot run the tool"),
  );
  await expect(session.mount()).rejects.toMatchObject({
    code: "tool_execution_unconfirmed",
  });
  expect(await session.ready()).toBe(false);
  await session.mount();
  expect(await session.ready()).toBe(true);
});

it("starts the same container again after the socket creator's command has expired", async () => {
  const session = await fixture(false);
  const creation = new AbortController();
  await withCommandDeadline(
    Date.now() + 25_000,
    async () => {
      session.server.listen(0, "127.0.0.1");
      await once(session.server, "listening");
    },
    creation.signal,
  );
  const address = session.server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture listener unavailable");
  const execute = session.execute.getMockImplementation()!;
  session.execute.mockImplementationOnce(async (command) => {
    expect(currentCommandDeadlineMs()).toBeUndefined();
    return execute(command);
  });
  const call = (action: string, tool: string) =>
    fetch(`http://127.0.0.1:${address.port}/tool`, {
      method: "POST",
      body: JSON.stringify({ action, tool }),
    });
  try {
    expect((await call("mount", "sample")).status).toBe(200);
    expect((await call("ready", "hitchlet")).status).toBe(200);
    creation.abort();
    session.workload.pid = 456;
    session.workload.startedAt = "restarted";
    expect(await session.ready()).toBe(false);
    expect((await call("mount", "sample")).status).toBe(200);
    expect((await call("ready", "hitchlet")).status).toBe(200);
    expect(await session.ready()).toBe(true);
  } finally {
    session.server.closeAllConnections();
    await new Promise<void>((resolve) => session.server.close(() => resolve()));
  }
});

it("revokes optional aliases from the previous workload before admitting its restart", async () => {
  const session = await fixture(false, true, false);
  await session.mount();
  session.workload.pid = 456;
  session.workload.startedAt = "restarted";
  session.server.listen(0, "127.0.0.1");
  await once(session.server, "listening");
  const address = session.server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture listener unavailable");
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/tool`, {
      method: "POST",
      body: JSON.stringify({ action: "ready", tool: "hitchlet" }),
    });
    expect(response.status).toBe(200);
    await expect(readFile(join(session.bin, "sample"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await session.mount();
    expect(session.probe).toHaveBeenCalledTimes(4);
  } finally {
    session.server.closeAllConnections();
    await new Promise<void>((resolve) => session.server.close(() => resolve()));
  }
});

it("serves workload requests after the operation that opened its listener has ended", async () => {
  const session = await fixture(false, true);
  await session.mount();
  const opener = new AbortController();
  await withCommandDeadline(
    Date.now() + 25_000,
    async () => {
      session.server.listen(0, "127.0.0.1");
      await once(session.server, "listening");
    },
    opener.signal,
  );
  opener.abort();
  try {
    const address = session.server.address();
    if (!address || typeof address === "string")
      throw new Error("Fixture listener unavailable");
    const response = await fetch(`http://127.0.0.1:${address.port}/tool`, {
      method: "POST",
      body: JSON.stringify({ action: "run", tool: "sample" }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      command: "/run/hitchlet-tools/bin/sample@1.0.0",
    });
  } finally {
    session.server.closeAllConnections();
    await new Promise<void>((resolve) => session.server.close(() => resolve()));
  }
});

it("recovers an interrupted withdrawal of pre-existing local shims", async () => {
  const session = await fixture(false);
  await session.mount();
  const names = await readdir(session.bin);
  const lock = names.find((name) => name.endsWith(".lock"));
  if (!lock) throw new Error("No lock for the existing tool");
  const gate = lock.replace(/\.lock$/u, ".active");
  for (const name of [
    "sample",
    "sample@1.0.0",
    "secondary",
    "secondary@1.0.0",
  ]) {
    const path = join(session.bin, name);
    const previous = (await readFile(path, "utf8")).replace(
      "/" + gate + '"',
      "/" + name + '"',
    );
    await writeFile(path, previous);
  }
  await unlink(join(session.bin, gate)).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  await writeFile(
    join(session.bin, lock.replace(/\.lock$/u, ".withdrawing")),
    "",
  );
  await unlink(join(session.bin, "sample@1.0.0"));
  await session.server.recoverEntries();
  await expect(readFile(join(session.bin, "sample"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readFile(join(session.bin, "secondary"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("keeps an incomplete OCI activation gated and removes it when reopening the session", async () => {
  const session = await fixture(false, true);
  await session.mount();
  const activation = (await readdir(session.bin)).find((name) =>
    name.endsWith(".active"),
  );
  if (!activation) throw new Error("No committed activation");
  const entry = join(session.bin, "sample");
  expect(await readFile(entry, "utf8")).toContain("/" + activation + '"');
  await unlink(join(session.bin, activation));
  expect(await session.ready()).toBe(false);
  await session.server.recoverEntries();
  await expect(readFile(entry)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await session.ready()).toBe(false);
  await session.mount();
  expect(await session.ready()).toBe(true);
  await unlink(join(session.bin, "secondary"));
  await session.server.recoverEntries();
  await expect(readFile(join(session.bin, activation))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readFile(entry)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rolls back a new attachment when the caller disconnects during its probe", async () => {
  const session = await fixture(true);
  const { promise: probing, resolve: started } = Promise.withResolvers<void>();
  const { promise: disconnected, resolve: closed } =
    Promise.withResolvers<void>();
  const { promise: probeFinished, resolve: finish } =
    Promise.withResolvers<void>();
  session.probe.mockImplementationOnce(async () => {
    started();
    await probeFinished;
  });
  session.server.on("request", (_request, response) =>
    response.once("close", closed),
  );
  session.server.listen(0, "127.0.0.1");
  await once(session.server, "listening");
  const address = session.server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture listener unavailable");
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${address.port}/tool`, {
    method: "POST",
    body: JSON.stringify({ action: "mount", tool: "sample" }),
    signal: controller.signal,
  }).catch((error: unknown) => error);
  try {
    await probing;
    controller.abort();
    await disconnected;
    finish();
    await vi.waitFor(() => {
      expect(session.execute.mock.calls.at(-1)?.[0].kind).toBe(
        RuntimeToolPackKind.Detach,
      );
    });
    expect(await readdir(session.bin)).not.toContain("sample");
    expect(await readdir(session.bin)).not.toContain("sample@1.0.0");
    expect(await request).toMatchObject({ name: "AbortError" });
  } finally {
    finish();
    session.server.closeAllConnections();
    await new Promise<void>((resolve) => session.server.close(() => resolve()));
  }
});

it("clears only staged probe entries", async () => {
  const bin = await mkdtemp(join(tmpdir(), "hitchlet-tool-probes-"));
  roots.push(bin);
  await writeFile(join(bin, ".probe-" + randomUUID()), "interrupted probe");
  await writeFile(join(bin, "python"), "published command");
  await writeFile(join(bin, ".probe-description"), "separate file");
  await clearStagedToolEntries(bin);
  expect((await readdir(bin)).sort()).toEqual([".probe-description", "python"]);
});

it.each([true, false])(
  "releases only a newly mounted disk on probe failure (created=%s)",
  async (created) => {
    const session = await fixture(created);
    session.probe
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("execution failed"));
    await expect(session.mount()).rejects.toMatchObject({
      code: "tool_execution_unconfirmed",
    });
    expect(await session.ready()).toBe(false);
    expect(session.probe).toHaveBeenLastCalledWith(
      "a".repeat(64),
      "/opt/hitchlet-tools/sample@1.0.0/bin/secondary",
      ["check"],
    );
    expect(session.execute.mock.calls.map(([action]) => action.kind)).toEqual(
      created
        ? [RuntimeToolPackKind.Attach, RuntimeToolPackKind.Detach]
        : [RuntimeToolPackKind.Attach],
    );
  },
);
