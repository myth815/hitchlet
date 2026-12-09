import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RuntimeToolPackKind,
  type RuntimeToolPackAction,
} from "@hitchlet/contracts/internal";
import { afterEach, expect, it, vi } from "vitest";
import { createLocalToolServer } from "../src/local-tool-session.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    access: async (path: string, mode?: number) => {
      if (!path.startsWith("/proc/")) await fs.access(path, mode);
    },
    readdir: async (path: string) => (path === "/proc" ? [] : fs.readdir(path)),
    readlink: async (path: string) =>
      path === "/proc/123/ns/pid" ? "pid:[123]" : fs.readlink(path),
  };
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true });
});

async function fixture(created: boolean) {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-tool-session-"));
  roots.push(root);
  const bin = join(root, ".hitchlet", "bin");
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
              commands: { sample: "primary", secondary: "secondary" },
              probe: { primary: ["--version"], secondary: ["check"] },
            },
          ],
        },
      },
      images: root,
      bin,
      root,
      inspect: async () => ({ pid: 123, startedAt: "start" }),
      probe,
      startup: {
        required: ["sample@1.0.0"],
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
    ready: () => server.startupReady(scope.containerId),
    verify,
  };
}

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
