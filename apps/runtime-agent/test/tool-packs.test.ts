import { createHash } from "node:crypto";
import {
  RuntimeToolPackKind,
  remoteVncToolId,
  runtimeToolPackActionSchema,
  runtimeToolCli,
  runtimeToolRoot,
} from "@hitchlet/contracts/internal";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeToolPacks, workloadHasStarted } from "../src/tool-packs.js";
import { withCommandDeadline } from "../src/command-exec.js";

const fixture = vi.hoisted(() => ({
  binds: new Map<string, string>(),
  shared: new Map<string, number>(),
  retired: new Set<string>(),
  bytes: Buffer.from("scoped tool fixture"),
  image: "",
  loseFirstPrivateCommand: false,
  mountObserved: undefined as ((stage: "loop" | "bind") => void) | undefined,
  unmountObserved: undefined as ((target: string) => void) | undefined,
  guestOnlyMounts: new Set<string>(),
  detachedDirectories: new Set<string>(),
  operations: [] as string[][],
  processes: new Map<string, string>(),
}));

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  createReadStream: (): AsyncIterable<Buffer> =>
    (async function* contents() {
      yield fixture.bytes;
    })(),
}));

/**
 * Returns the mountinfo record emitted by the native test substitute.
 * @param source - Current host identity for the bind or loop device.
 * @param target - Exact mount point being inspected.
 * @param device - Kernel device identity to report.
 * @param id - Mount ID in the selected namespace.
 * @param parentId - Actual kernel parent of this mount.
 * @param root - Directory within the backing filesystem.
 * @param readOnly - Whether the selected mount is read-only.
 * @returns One line of synthetic kernel mount facts.
 */
function mountLine(
  source: string,
  target: string,
  device: string,
  id: number,
  parentId: number = 1,
  root: string = "/",
  readOnly: boolean = source.startsWith("/dev/loop"),
): string {
  const group: number | undefined = fixture.shared.get(target);
  const optional: string = group ? ` shared:${group}` : "";
  const options: string = readOnly ? "ro" : "rw";
  return `${id} ${parentId} ${device} ${root} ${target} ${options}${optional} - ext4 ${source} ${options}`;
}

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  mkdir: vi.fn(),
  rmdir: vi.fn().mockResolvedValue(undefined),
  readdir: async (directory: string) => {
    const prefix: string = `${directory}/`;
    return [
      ...new Set([...fixture.binds.keys(), ...fixture.detachedDirectories]),
    ]
      .filter((target: string): boolean => target.startsWith(prefix))
      .map((target: string): string => target.slice(prefix.length))
      .filter((name: string): boolean => !name.includes("/"))
      .map((name: string) => ({
        name,
        isDirectory: (): boolean => true,
        isSymbolicLink: (): boolean => false,
      }));
  },
  realpath: async (path: string): Promise<string> => path,
  readlink: async (): Promise<string> => "mnt:[1]",
  writeFile: async (path: string): Promise<void> => {
    fixture.retired.add(path);
  },
  lstat: async (path: string, options?: { bigint?: boolean }) => {
    if (path.includes("/retired/") && !fixture.retired.has(path))
      throw Object.assign(new Error("Not found"), { code: "ENOENT" });
    const isImage: boolean = path.endsWith(".ext4");
    return {
      isFile: () => isImage,
      isDirectory: () => !isImage,
      uid: options?.bigint ? 0n : 0,
      mode: options?.bigint ? 0o444n : 0o755,
      dev: 1n,
      ino: 1n,
      ctimeNs: 1n,
    };
  },
  readFile: async (path: string): Promise<string> => {
    if (path.endsWith("/cmdline") || path.endsWith("/children")) {
      const value = fixture.processes.get(path);
      if (value !== undefined) return value;
      throw Object.assign(new Error("Not found"), { code: "ENOENT" });
    }
    if (path.endsWith("/.hitchlet/session.json"))
      throw Object.assign(new Error("Not found"), { code: "ENOENT" });
    if (path.endsWith("backing_file")) return fixture.image;
    if (path.endsWith("/ro")) return "1";
    if (path === "/proc/self/mountinfo") {
      const entries: readonly [string, string][] = [...fixture.binds.entries()];
      return [
        mountLine("/dev/sda1", "/", "8:1", 1),
        ...entries.flatMap(([target, source], index) => {
          const loop = /^\/dev\/loop(\d+)$/u.exec(source)?.[1];
          const root: string = target.slice(0, target.lastIndexOf("/"));
          const parentIndex: number = entries.findIndex(
            ([point]): boolean => point === root,
          );
          const line: string = mountLine(
            source,
            target,
            loop ? `7:${loop}` : "8:1",
            index + 8,
            parentIndex === -1 ? 1 : parentIndex + 8,
            loop ? "/" : source,
          );
          // The live Linux guest exposed a second, identical path from the outer shared peer.
          return target.endsWith("/first-1/shell-tools")
            ? [mountLine(source, target, "7:8", 99), line]
            : [line];
        }),
      ].join("\n");
    }
    const scope: string =
      path === "/proc/30001/mountinfo" ? "first-1" : "second-1";
    const packPaths: readonly string[] = [
      ...fixture.binds.keys(),
      ...fixture.guestOnlyMounts,
    ]
      .filter((target: string): boolean => target.includes(`/${scope}/`))
      .map((target: string): string =>
        target.slice(target.lastIndexOf("/") + 1),
      );
    return packPaths.length > 0
      ? [
          mountLine(
            "/dev/sda1",
            runtimeToolRoot,
            "8:1",
            15,
            1,
            `/${scope}`,
            true,
          ),
          ...packPaths.map((pack: string, index: number): string =>
            mountLine(
              "/dev/loop8",
              `${runtimeToolRoot}/${pack}`,
              "7:8",
              index + 51,
              15,
            ),
          ),
        ].join("\n")
      : "";
  },
}));

vi.mock("../src/command-exec.js", async (original) => ({
  ...(await original<typeof import("../src/command-exec.js")>()),
  runFixedCommand: async (
    name: string,
    args: readonly string[],
  ): Promise<void> => {
    fixture.operations.push([name, ...args]);
    const target: string = args.at(-1)!;
    if (name === "umount") {
      fixture.binds.delete(target);
      fixture.unmountObserved?.(target);
    } else if (args[0] === "--make-private") {
      if (fixture.loseFirstPrivateCommand) {
        fixture.loseFirstPrivateCommand = false;
        throw new Error("Interrupted before isolating the new self-bind");
      }
      fixture.shared.delete(target);
    } else if (args[0] === "--make-shared")
      fixture.shared.set(target, fixture.operations.length + 5);
    else if (args[0] === "-t") {
      fixture.image = args.at(-2)!;
      fixture.binds.set(target, "/dev/loop8");
      fixture.mountObserved?.("loop");
    } else if (args[0] === "--bind") {
      fixture.binds.set(target, fixture.binds.get(args[1]!) ?? args[1]!);
      if (args[1] === target)
        fixture.shared.set(target, fixture.shared.get("/")!);
      else fixture.mountObserved?.("bind");
    }
  },
}));

afterEach(() => {
  fixture.processes.clear();
  vi.unstubAllGlobals();
  fixture.binds.clear();
  fixture.shared.clear();
  fixture.retired.clear();
  fixture.image = "";
  fixture.loseFirstPrivateCommand = false;
  fixture.mountObserved = undefined;
  fixture.unmountObserved = undefined;
  fixture.guestOnlyMounts.clear();
  fixture.detachedDirectories.clear();
  fixture.operations.length = 0;
});

/** Constructs the original two workload identities in a host with a shared root. */
function setupRuntime() {
  vi.stubGlobal("process", { ...process, platform: "linux", geteuid: () => 0 });
  fixture.shared.set("/", 1);
  const directory: string = "/var/lib/test-hitchlet-tools";
  const firstId: string = "a".repeat(64);
  const secondId: string = "b".repeat(64);
  const digest: string = `sha256:${createHash("sha256").update(fixture.bytes).digest("hex")}`;
  const identity = {
    installationId: "sample-installation",
    nativeEngineId: "sample-engine",
    runtimeIdentityId: "sample-runtime",
  };
  const owners: Set<string> = new Set<string>();
  const stopped: Set<string> = new Set<string>();
  const engine = {
    assertEngine: async (): Promise<string> => identity.nativeEngineId,
    probeTool: async (): Promise<void> => {},
    toolPackAllocationContainers: async (
      allocationId: string,
    ): Promise<readonly string[]> =>
      owners.has(allocationId) ? [firstId] : [],
    inspectToolPackContainer: async (containerId: string): Promise<unknown> => {
      const allocation: string = containerId === firstId ? "first" : "second";
      const running = !stopped.has(containerId);
      return {
        id: containerId,
        pid: running ? (containerId === firstId ? 30001 : 30002) : 0,
        running,
        startedAt: "stable",
        labels: {
          "io.hitchlet.installation": identity.installationId,
          "io.hitchlet.runtime": identity.runtimeIdentityId,
          "io.hitchlet.allocation": allocation,
          "io.hitchlet.generation": "1",
          "io.hitchlet.purpose": "tenant",
        },
        mounts: [
          {
            Type: "bind",
            Source: `${directory}/allocations/${allocation}-1`,
            Destination: runtimeToolRoot,
            RW: false,
            Propagation: "rslave",
          },
        ],
      };
    },
  };
  /**
   * Starts a Runtime worker over the same host filesystem state.
   * @param approved - Current list of digests eligible for attachment.
   * @param session - Optional configuration for a managed tool session.
   * @returns A worker targeting the fixture Engine.
   */
  function makeWorker(
    approved: readonly string[] = [digest],
    session?: ConstructorParameters<typeof RuntimeToolPacks>[2]["session"],
  ): RuntimeToolPacks {
    return new RuntimeToolPacks(identity, engine, {
      directory,
      packs: {
        "shell-tools": approved,
        git: [digest],
        [remoteVncToolId]: [digest],
      },
      session,
    });
  }
  const common = {
    ...identity,
    requestId: "02aa18c2-cce4-4d65-a911-cb1aba4394e7",
    generation: 1,
  };
  const first = { ...common, allocationId: "first" };
  const second = { ...common, allocationId: "second" };
  const attachFirst = {
    toolId: "shell-tools",
    ...first,
    kind: RuntimeToolPackKind.Attach as const,
    containerId: firstId,
    digest,
  };
  return {
    directory,
    first,
    second,
    attachFirst,
    owners,
    stopped,
    secondId,
    digest,
    makeWorker,
  };
}

it("rejects ambiguous startup aliases before writing a session record", async () => {
  const { makeWorker, digest, directory, first } = setupRuntime();
  const release = {
    version: "1.0.0",
    digest,
    commands: { sh: "sh" },
    probe: ["--version"],
  };
  const runtime = makeWorker([digest], {
    cli: { path: directory + "/hitchlet", digest },
    packages: { "shell-tools": release, git: release },
  });
  await expect(
    runtime.execute({
      ...first,
      kind: RuntimeToolPackKind.Prepare,
      session: { required: [] },
    }),
  ).rejects.toThrow("Multiple tool packs claim the same command");
  expect(fixture.retired.size).toBe(0);
});

it("waits for the image command to take over the Docker workload process", async () => {
  const bootstrap = [runtimeToolCli, "init", "--", "/bin/sleep", "60"];
  const cmdline = (pid: number, args: readonly string[]) =>
    fixture.processes.set(`/proc/${pid}/cmdline`, args.join("\0") + "\0");
  await expect(workloadHasStarted(30001)).resolves.toBe(false);
  cmdline(30001, bootstrap);
  await expect(workloadHasStarted(30001)).resolves.toBe(false);
  cmdline(30001, ["/bin/sleep", "60"]);
  await expect(workloadHasStarted(30001)).resolves.toBe(true);

  cmdline(30001, ["/sbin/docker-init", "--", ...bootstrap]);
  fixture.processes.set("/proc/30001/task/30001/children", "30002 ");
  cmdline(30002, bootstrap);
  await expect(workloadHasStarted(30001)).resolves.toBe(false);
  cmdline(30002, ["/bin/sleep", "60"]);
  await expect(workloadHasStarted(30001)).resolves.toBe(true);
  fixture.processes.delete("/proc/30002/cmdline");
  await expect(workloadHasStarted(30001)).resolves.toBe(false);
});

it("qualifies both original mount namespaces, reuses one ext4 and retires only the returned generation", async () => {
  const { first, second, attachFirst, owners, secondId, digest, makeWorker } =
    setupRuntime();
  const worker: RuntimeToolPacks = makeWorker();
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  await worker.execute({ ...second, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  owners.add("second");
  await expect(worker.execute(attachFirst)).resolves.toMatchObject({
    mount: { readOnly: true, target: `${runtimeToolRoot}/shell-tools` },
  });
  await expect(worker.execute(attachFirst)).resolves.toMatchObject({
    mount: { id: "51" },
  });
  await worker.execute({
    ...second,
    toolId: "shell-tools",
    containerId: secondId,
    digest,
    kind: RuntimeToolPackKind.Attach,
  });
  expect(
    fixture.operations.filter(
      (operation: string[]): boolean => operation[1] === "-t",
    ),
  ).toHaveLength(1);
  await expect(
    worker.execute({ ...first, kind: RuntimeToolPackKind.Release }),
  ).rejects.toThrow("until its Docker containers are absent");
  owners.delete("first");
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Release });
  await expect(worker.execute(attachFirst)).rejects.toThrow(
    "has been returned",
  );
  expect(
    [...fixture.binds.keys()].some((path: string): boolean =>
      path.endsWith("/second-1/shell-tools"),
    ),
  ).toBe(true);
  expect(
    [...fixture.binds.keys()].some((path: string): boolean =>
      path.includes("/cache/"),
    ),
  ).toBe(true);
  owners.delete("second");
  // The Runtime can be restarted with a new allowlist while the old pack is mounted.
  // Retirement still recognizes the previous verified cache without authorizing new attaches.
  const restarted: RuntimeToolPacks = makeWorker([`sha256:${"b".repeat(64)}`]);
  await restarted.execute({ ...second, kind: RuntimeToolPackKind.Release });
  expect(fixture.binds.size).toBe(0);
  expect(
    runtimeToolPackActionSchema.safeParse({ ...attachFirst, path: "/tmp/any" })
      .success,
  ).toBe(false);
  const { toolId: _toolId, ...withoutKey } = attachFirst;
  expect(runtimeToolPackActionSchema.safeParse(withoutKey).success).toBe(false);
});

it("resumes an interrupted self-bind by moving it out of the host peer group", async () => {
  const { directory, first, makeWorker } = setupRuntime();
  const root: string = `${directory}/allocations/first-1`;
  const request = { ...first, kind: RuntimeToolPackKind.Prepare as const };
  fixture.loseFirstPrivateCommand = true;
  await expect(makeWorker().execute(request)).rejects.toThrow(
    "Interrupted before isolating",
  );
  expect(fixture.shared.get(root)).toBe(fixture.shared.get("/"));
  await expect(makeWorker().execute(request)).resolves.toMatchObject({
    rootSource: root,
  });
  expect(fixture.shared.get(root)).not.toBe(fixture.shared.get("/"));
  expect(
    fixture.operations.filter(
      (entry: string[]): boolean => entry[1] === "--bind",
    ),
  ).toHaveLength(1);
});

it("keeps a generation in cleanup when the observed root belongs to a foreign bind", async () => {
  const { directory, first, makeWorker } = setupRuntime();
  const root: string = `${directory}/allocations/first-1`;
  fixture.binds.set(root, "/unrelated-data");
  await expect(
    makeWorker().execute({ ...first, kind: RuntimeToolPackKind.Release }),
  ).rejects.toThrow("does not bind the original allocation directory");
  expect(fixture.binds.get(root)).toBe("/unrelated-data");
  expect(fixture.operations).toHaveLength(0);
});

it("retries cleanup after proving that the surviving child uses its original managed cache", async () => {
  const { directory, first, attachFirst, owners, digest, makeWorker } =
    setupRuntime();
  const worker: RuntimeToolPacks = makeWorker();
  const request = { ...first, kind: RuntimeToolPackKind.Release as const };
  const cache: string = `${directory}/cache/${digest.slice(7)}`;
  const target: string = `${directory}/allocations/first-1/shell-tools`;
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  await worker.execute(attachFirst);
  owners.delete("first");
  fixture.binds.delete(cache);
  await expect(worker.execute(request)).rejects.toThrow(
    "does not use the host's managed cache",
  );
  expect(fixture.binds.get(target)).toBe("/dev/loop8");
  expect(
    fixture.operations.some(
      (entry: string[]): boolean => entry[0] === "umount",
    ),
  ).toBe(false);
  fixture.binds.set(cache, "/dev/loop8");
  await expect(makeWorker().execute(request)).resolves.toMatchObject({
    kind: RuntimeToolPackKind.Release,
  });
  expect(fixture.binds.size).toBe(0);
});

it("returns the lease with an unlinked staged image and leaves unrelated cache mounts alone", async () => {
  const { directory, first, attachFirst, owners, digest, makeWorker } =
    setupRuntime();
  const worker = makeWorker();
  const unrelated = `${directory}/cache/${"b".repeat(64)}`;
  fixture.binds.set(unrelated, "/dev/loop9");
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  await worker.execute(attachFirst);
  fixture.image += " (deleted)";
  await expect(worker.execute(attachFirst)).rejects.toThrow(
    "immutable backing image",
  );
  owners.delete("first");
  await expect(
    worker.execute({ ...first, kind: RuntimeToolPackKind.Release }),
  ).resolves.toMatchObject({ kind: RuntimeToolPackKind.Release });
  expect(fixture.binds.has(`${directory}/cache/${digest.slice(7)}`)).toBe(
    false,
  );
  expect([...fixture.binds.keys()]).toEqual([unrelated]);
});

it("collects an orphaned loop mount during Agent restart", async () => {
  const { directory, digest, makeWorker } = setupRuntime();
  const cache = `${directory}/cache/${digest.slice(7)}`;
  fixture.image = `${directory}/images/${digest.slice(7)}.ext4 (deleted)`;
  fixture.binds.set(cache, "/dev/loop8");
  await makeWorker().restoreSessions();
  expect(fixture.binds.has(cache)).toBe(false);
});

it.each(["loop", "bind"] as const)(
  "reclaims a new %s mount when cancellation wins before readback",
  async (interrupted) => {
    const { directory, first, attachFirst, owners, makeWorker } =
      setupRuntime();
    const worker = makeWorker();
    const controller = new AbortController();
    await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
    owners.add("first");
    fixture.mountObserved = (stage) => {
      if (stage === interrupted) controller.abort();
    };
    await expect(
      withCommandDeadline(
        Date.now() + 25_000,
        () => worker.execute(attachFirst),
        controller.signal,
      ),
    ).rejects.toThrow("Fixed command timed out");
    expect([...fixture.binds.keys()]).toEqual([
      `${directory}/allocations/first-1`,
    ]);
  },
);

it.each([RuntimeToolPackKind.Detach, RuntimeToolPackKind.Release] as const)(
  "reclaims the idle loop after an interrupted %s whose bind already disappeared",
  async (kind) => {
    const { directory, first, attachFirst, owners, makeWorker } =
      setupRuntime();
    const worker = makeWorker();
    const target = `${directory}/allocations/first-1/shell-tools`;
    const request =
      kind === RuntimeToolPackKind.Detach
        ? {
            ...first,
            kind,
            toolId: attachFirst.toolId,
            containerId: attachFirst.containerId,
          }
        : { ...first, kind };
    await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
    owners.add("first");
    await worker.execute(attachFirst);
    if (kind === RuntimeToolPackKind.Release) owners.delete("first");
    fixture.unmountObserved = (removed) => {
      if (removed === target)
        throw new Error("Native unmount response was lost");
    };
    await expect(worker.execute(request)).rejects.toThrow(/response was lost/u);
    expect(fixture.binds.has(target)).toBe(false);
    fixture.unmountObserved = undefined;
    await expect(worker.execute(request)).resolves.toMatchObject({ kind });
    expect(
      [...fixture.binds.keys()].filter((path) => path.includes("/cache/")),
    ).toEqual([]);
  },
);

it("retains the loop until the original container confirms unmount", async () => {
  const { directory, digest, first, attachFirst, owners, makeWorker } =
    setupRuntime();
  const worker = makeWorker();
  const target = `${directory}/allocations/first-1/shell-tools`;
  const request = {
    ...first,
    kind: RuntimeToolPackKind.Detach as const,
    toolId: attachFirst.toolId,
    containerId: attachFirst.containerId,
  };
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  await worker.execute(attachFirst);
  fixture.unmountObserved = (removed) => {
    if (removed === target) fixture.guestOnlyMounts.add(target);
  };
  await expect(worker.execute(request)).rejects.toThrow(
    /not visible in the original container/u,
  );
  const cache = `${directory}/cache/${digest.slice(7)}`;
  expect(fixture.binds.has(cache)).toBe(true);
  fixture.guestOnlyMounts.delete(target);
  await expect(worker.execute(request)).resolves.toMatchObject({
    kind: RuntimeToolPackKind.Detach,
  });
  expect(fixture.binds.has(cache)).toBe(false);
});

it("reclaims a retired workload's pending loop from an already detached tool directory", async () => {
  const { directory, digest, first, attachFirst, owners, makeWorker } =
    setupRuntime();
  const worker = makeWorker();
  const target = `${directory}/allocations/first-1/shell-tools`;
  const cache = `${directory}/cache/${digest.slice(7)}`;
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  await worker.execute(attachFirst);
  fixture.unmountObserved = (path) => {
    if (path === target) fixture.guestOnlyMounts.add(path);
  };
  await expect(
    worker.execute({
      ...first,
      kind: RuntimeToolPackKind.Detach,
      toolId: attachFirst.toolId,
      containerId: attachFirst.containerId,
    }),
  ).rejects.toThrow(/not visible in the original container/u);
  expect(fixture.binds.has(cache)).toBe(true);
  fixture.detachedDirectories.add(target);
  fixture.guestOnlyMounts.delete(target);
  owners.delete("first");
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Release });
  expect(fixture.binds.has(cache)).toBe(false);
});

it("attaches and returns only the original allocation's registered packs", async () => {
  const { first, attachFirst, owners, makeWorker } = setupRuntime();
  const worker: RuntimeToolPacks = makeWorker();
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  await worker.execute(attachFirst);
  const named = { ...attachFirst, toolId: "git" };
  await expect(worker.execute(named)).resolves.toMatchObject({
    toolId: "git",
    mount: { readOnly: true, target: `${runtimeToolRoot}/git` },
  });
  await expect(
    worker.execute({ ...named, toolId: "unregistered" }),
  ).rejects.toThrow();
  expect(
    [...fixture.binds.keys()].filter((path: string): boolean =>
      path.includes("/cache/"),
    ),
  ).toHaveLength(1);
  owners.delete("first");
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Release });
  expect(fixture.binds.size).toBe(0);
});

it("resolves, attaches and detaches the VNC package on a reserved root without a tool session", async () => {
  const { first, attachFirst, digest, owners, makeWorker } = setupRuntime();
  const worker = makeWorker();
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  const target = {
    ...first,
    containerId: attachFirst.containerId,
    toolId: remoteVncToolId,
  };
  await expect(
    worker.execute({ ...target, kind: RuntimeToolPackKind.Resolve }),
  ).resolves.toMatchObject({ release: { digest } });
  await expect(
    worker.execute({ ...target, kind: RuntimeToolPackKind.Attach, digest }),
  ).resolves.toMatchObject({
    mount: { readOnly: true, target: `${runtimeToolRoot}/${remoteVncToolId}` },
  });
  await worker.execute({ ...target, kind: RuntimeToolPackKind.Detach });
  expect(
    [...fixture.binds.keys()].some((path) => path.endsWith("/remote-vnc")),
  ).toBe(false);
  expect(owners.has("first")).toBe(true);
});

it("detaches the desktop after Docker has stopped while keeping the reserved tool root", async () => {
  const { first, attachFirst, digest, owners, stopped, makeWorker, directory } =
    setupRuntime();
  const worker = makeWorker();
  await worker.execute({ ...first, kind: RuntimeToolPackKind.Prepare });
  owners.add("first");
  const target = {
    ...first,
    containerId: attachFirst.containerId,
    toolId: remoteVncToolId,
  };
  await worker.execute({ ...target, kind: RuntimeToolPackKind.Attach, digest });
  stopped.add(target.containerId);
  await worker.execute({ ...target, kind: RuntimeToolPackKind.Detach });
  const source = `${directory}/allocations/first-1`;
  expect(fixture.binds.has(`${source}/${remoteVncToolId}`)).toBe(false);
  expect(fixture.binds.has(source)).toBe(true);
  await expect(
    worker.execute({ ...target, kind: RuntimeToolPackKind.Attach, digest }),
  ).rejects.toThrow("not the current authorized workload");
});
