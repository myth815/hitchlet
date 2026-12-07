import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { ToolPackIdSchema, toolPackMountPath } from "@hitchlet/contracts";
import {
  RuntimeToolPackKind,
  runtimeToolPackActionSchema,
  runtimeToolPackResultSchema,
  runtimeToolRoot,
  legacyRuntimeToolPackId,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import { z } from "zod";
import {
  currentCommandDeadlineMs,
  runFixedCommand,
  withCommandDeadline,
} from "./command-exec.js";
import type { LocalEngine } from "./engine.js";
import { parseMountInfo } from "./storage.js";

type ToolAction<K extends RuntimeToolPackKind> = Extract<
  RuntimeToolPackAction,
  { kind: K }
>;
type ToolIdentity = Pick<
  RuntimeToolPackAction,
  "installationId" | "runtimeIdentityId" | "nativeEngineId"
>;
type ToolEngine = Pick<
  LocalEngine,
  "assertEngine" | "inspectToolPackContainer" | "toolPackAllocationContainers"
>;
type Mount = ReturnType<typeof parseMountInfo>[number];
const containerFacts = z.object({
  id: z.string(),
  pid: z.number().int().positive(),
  running: z.literal(true),
  startedAt: z.string().min(1),
  labels: z.record(z.string(), z.string()),
  mounts: z.array(
    z.object({
      Type: z.string(),
      Source: z.string().optional(),
      Destination: z.string(),
      RW: z.boolean(),
      Propagation: z.string(),
    }),
  ),
});

/**
 * Reports whether a filesystem operation found that its exact target is absent.
 * @param error - Node filesystem operation failure, if any.
 * @returns Whether this was a missing-path error.
 */
function isAbsent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

/**
 * Verifies a canonical, root-owned host directory before using it for mounts.
 * @param directory - Protected directory supplied by the Runtime configuration.
 */
async function assertProtectedDirectory(directory: string): Promise<void> {
  if ((await realpath(directory)) !== directory)
    throw new Error("Tool pack directory must be canonical");
  for (
    let candidate: string = directory;
    candidate !== "/";
    candidate = dirname(candidate)
  ) {
    const facts: Awaited<ReturnType<typeof lstat>> = await lstat(candidate);
    if (!facts.isDirectory() || facts.uid !== 0 || (facts.mode & 0o022) !== 0)
      throw new Error(
        "Tool pack directory must be protected by the host administrator",
      );
  }
}

/**
 * Builds an exact allocation-specific mount point below a configured root.
 * @param action - Trusted, validated Runtime tool action.
 * @returns One deterministic directory name, stable across Agent restarts.
 */
function allocationDirectoryName(action: RuntimeToolPackAction): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(action.allocationId))
    throw new Error("Invalid tool allocation directory identity");
  return `${action.allocationId}-${action.generation}`;
}

/**
 * Selects the only mount at a path, rejecting a shadowed host binding.
 * @param rows - Actual mount facts for the relevant namespace.
 * @param path - Exact absolute mount point.
 * @returns The mount record when that path currently has a mount.
 */
function exactMount(rows: readonly Mount[], path: string): Mount | undefined {
  const selected: Mount[] = rows.filter(
    (row: Mount): boolean => row.point === path,
  );
  if (selected.length > 1) throw new Error("Tool mount point is shadowed");
  return selected[0];
}

/**
 * Confirms the allocation mount is a bind of its own directory, not a foreign volume.
 * @param rows - Current host mount facts.
 * @param source - Exact per-allocation root.
 * @returns The root and its actual mount parent, if mounted.
 */
function allocationRootMount(
  rows: readonly Mount[],
  source: string,
): Readonly<{ root: Mount; parent: Mount }> | undefined {
  const root: Mount | undefined = exactMount(rows, source);
  if (!root) return undefined;
  const parent: Mount | undefined = rows.find(
    (row: Mount): boolean => row.id === root.parentId,
  );
  const path: string = parent ? relative(parent.point, source) : "";
  if (
    !parent ||
    !path ||
    path === ".." ||
    path.startsWith("../") ||
    root.device !== parent.device ||
    root.fs !== parent.fs ||
    root.root !== join(parent.root, path)
  )
    throw new Error(
      "Tool root does not bind the original allocation directory",
    );
  return { root, parent };
}

/**
 * Identifies the kernel peer group of a mount, when the mount is shared.
 * @param mount - One host mount record.
 * @returns The `shared` propagation field, if present.
 */
function sharedPeer(mount: Mount): string | undefined {
  return mount.optional.find((value: string): boolean =>
    value.startsWith("shared:"),
  );
}

/**
 * Selects the child of the dedicated root when old shared peers report the same path twice.
 * @param rows - Current host mount facts.
 * @param source - Exact allocation root mounted into the original container.
 * @param target - Fixed nested tool-pack path.
 * @returns Verified binding under the intended host parent, if present.
 */
function allocationToolMount(
  rows: readonly Mount[],
  source: string,
  target: string,
): Mount | undefined {
  const candidates: readonly Mount[] = rows.filter(
    (row: Mount): boolean => row.point === target,
  );
  if (!candidates.length) return undefined;
  const root: Mount | undefined = allocationRootMount(rows, source)?.root;
  const children: readonly Mount[] = candidates.filter(
    (row: Mount): boolean => row.parentId === root?.id,
  );
  const child: Mount | undefined = children[0];
  if (
    children.length !== 1 ||
    !child ||
    child.fs !== "ext4" ||
    !/^\/dev\/loop\d+$/u.test(child.source) ||
    candidates.some(
      (row: Mount): boolean =>
        row.device !== child.device ||
        row.source !== child.source ||
        row.root !== child.root ||
        row.fs !== child.fs ||
        !row.options.includes("ro"),
    )
  )
    throw new Error(
      "Tool mount does not belong to the prepared allocation root",
    );
  return child;
}

/**
 * Verifies the registered immutable Linux disk image has the advertised digest.
 * @param file - Exact file under the protected Runtime image directory.
 * @param digest - Approved content digest with its algorithm prefix.
 */
async function verifyImage(file: string, digest: string): Promise<void> {
  const before = await lstat(file, { bigint: true });
  if (
    !before.isFile() ||
    before.uid !== 0n ||
    (before.mode & 0o222n) !== 0n ||
    (await realpath(file)) !== file
  )
    throw new Error("Tool package must be an immutable root-owned image");
  const remaining: number =
    (currentCommandDeadlineMs() ?? Date.now() + 20_000) - Date.now();
  if (remaining <= 0) throw new Error("Tool verification deadline expired");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, {
    signal: AbortSignal.timeout(remaining),
  }))
    hash.update(chunk);
  const after = await lstat(file, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.ctimeNs !== after.ctimeNs ||
    `sha256:${hash.digest("hex")}` !== digest
  )
    throw new Error("Tool package does not match its approved digest");
}

/** Native Linux host attachment of registered packages on managed Docker. */
export class RuntimeToolPacks {
  private pending: Promise<unknown> = Promise.resolve();

  /**
   * Binds the mount executor to a single Engine and an administrator-staged image directory.
   * @param identity - Runtime ownership expected on every action.
   * @param engine - Local Docker CLI adapter.
   * @param config - Protected root and deployment-provided package registry.
   */
  public constructor(
    private readonly identity: ToolIdentity,
    private readonly engine: ToolEngine,
    private readonly config: Readonly<{
      directory: string;
      packs?: Readonly<Record<string, readonly string[]>> | undefined;
      vscodeDigests?: readonly string[] | undefined;
    }>,
  ) {}

  /**
   * Applies a plant-and-observe action using fixed host commands and actual mount facts.
   * @param action - Controller action bound to one Runtime and allocation generation.
   * @returns Verified state after applying or reading back any existing action.
   */
  public execute(
    action: RuntimeToolPackAction,
  ): Promise<RuntimeToolPackResult> {
    const run: Promise<RuntimeToolPackResult> = this.pending.then(
      this.run.bind(this, action),
      this.run.bind(this, action),
    );
    this.pending = run;
    return run;
  }

  /**
   * Gives each serialized action an execution budget including disk verification.
   * @param input - Runtime command to execute.
   * @returns Verified state of the requested action.
   */
  private run(input: RuntimeToolPackAction): Promise<RuntimeToolPackResult> {
    return withCommandDeadline(
      Date.now() + 25_000,
      this.apply.bind(this, runtimeToolPackActionSchema.parse(input)),
    );
  }

  /**
   * Executes in the host mount namespace, using only fixed storage and mount paths.
   * @param action - Validated request within the action deadline.
   * @returns The exact verified state after applying the action.
   */
  private async apply(
    action: RuntimeToolPackAction,
  ): Promise<RuntimeToolPackResult> {
    if (
      action.installationId !== this.identity.installationId ||
      action.runtimeIdentityId !== this.identity.runtimeIdentityId ||
      action.nativeEngineId !== this.identity.nativeEngineId ||
      (await this.engine.assertEngine()) !== action.nativeEngineId
    )
      throw new Error("Tool Runtime identity mismatch");
    if (
      process.platform !== "linux" ||
      process.geteuid?.() !== 0 ||
      (await readlink("/proc/self/ns/mnt")) !==
        (await readlink("/proc/1/ns/mnt"))
    )
      throw new Error("Tool-pack mounts require the native Linux host Runtime");
    const directory: string = this.config.directory;
    await assertProtectedDirectory(directory);
    const allocations: string = join(directory, "allocations");
    const cache: string = join(directory, "cache");
    const retired: string = join(directory, "retired");
    for (const stateDirectory of [allocations, cache, retired]) {
      await mkdir(stateDirectory, { mode: 0o700, recursive: true });
      await assertProtectedDirectory(stateDirectory);
    }
    const name: string = allocationDirectoryName(action);
    const source: string = join(allocations, name);
    const marker: string = join(retired, name);
    if (action.kind === RuntimeToolPackKind.Release) {
      await this.release(action, marker, source);
      return runtimeToolPackResultSchema.parse(action);
    }
    const tombstone = await lstat(marker).catch((error: unknown) => {
      if (isAbsent(error)) return undefined;
      throw error;
    });
    if (tombstone) throw new Error("Tool allocation has been returned");
    if (action.kind === RuntimeToolPackKind.Prepare) {
      await this.prepare(action, source);
      return runtimeToolPackResultSchema.parse({
        ...action,
        rootSource: source,
      });
    }
    const toolId: string = action.toolId ?? legacyRuntimeToolPackId;
    const target: string = join(source, toolId);
    const mountPath: string = toolPackMountPath(toolId);
    await this.assertSharedRoot(source);
    const before = await this.owner(action, source);
    if (action.kind === RuntimeToolPackKind.Detach) {
      await this.unmountToolBinding(source, target);
      const after = await this.owner(action, source);
      if (
        before.pid !== after.pid ||
        before.startedAt !== after.startedAt ||
        exactMount(await this.mounts(after.pid), mountPath)
      )
        throw new Error(
          "Tool pack detach is not visible in the original container",
        );
      await this.releaseUnusedPacks();
      return runtimeToolPackResultSchema.parse(action);
    }
    const cached: Mount = await this.cachePack(toolId, action.digest);
    const current = await this.owner(action, source);
    if (before.pid !== current.pid || before.startedAt !== current.startedAt)
      throw new Error("Tool target changed while preparing the package");
    if (!allocationToolMount(await this.mounts(), source, target)) {
      await mkdir(target, { mode: 0o755, recursive: true });
      await assertProtectedDirectory(target);
      await runFixedCommand("mount", ["--bind", cached.point, target]);
    }
    const after = await this.owner(action, source);
    const host: Mount | undefined = allocationToolMount(
      await this.mounts(),
      source,
      target,
    );
    const namespace: readonly Mount[] = await this.mounts(after.pid);
    const mounted: Mount | undefined = exactMount(namespace, mountPath);
    const containerRoot: Mount | undefined = exactMount(
      namespace,
      runtimeToolRoot,
    );
    if (
      before.pid !== after.pid ||
      before.startedAt !== after.startedAt ||
      !host ||
      !mounted ||
      !containerRoot ||
      mounted.parentId !== containerRoot.id ||
      !containerRoot.options.includes("ro") ||
      host.device !== cached.device ||
      mounted.device !== cached.device ||
      host.root !== cached.root ||
      mounted.root !== cached.root ||
      host.source !== cached.source ||
      mounted.source !== cached.source ||
      host.fs !== "ext4" ||
      mounted.fs !== "ext4" ||
      !host.options.includes("ro") ||
      !mounted.options.includes("ro")
    )
      throw new Error(
        "Tool pack is not mounted read-only in the original container",
      );
    return runtimeToolPackResultSchema.parse({
      ...action,
      mount: {
        id: mounted.id,
        device: mounted.device,
        source: mounted.source,
        target: mountPath,
        filesystem: "ext4",
        readOnly: true,
      },
    });
  }

  /**
   * Prepares one empty bind source with a single shared propagation root.
   * @param action - Generation being prepared for Docker creation.
   * @param source - Protected allocation directory to bind into the container.
   */
  private async prepare(
    action: ToolAction<RuntimeToolPackKind.Prepare>,
    source: string,
  ): Promise<void> {
    await mkdir(source, { mode: 0o755, recursive: true });
    await assertProtectedDirectory(source);
    const rows: readonly Mount[] = await this.mounts();
    const withinRoot: boolean = rows.some((row) =>
      row.point.startsWith(`${source}/`),
    );
    const existing = allocationRootMount(rows, source);
    const group: string | undefined = existing && sharedPeer(existing.root);
    const hasOwnGroup: boolean =
      existing !== undefined &&
      group !== undefined &&
      group !== sharedPeer(existing.parent);
    if (!hasOwnGroup) {
      if (
        withinRoot ||
        (
          await this.engine.toolPackAllocationContainers(
            action.allocationId,
            action.generation,
          )
        ).length
      )
        throw new Error(
          "Cannot change propagation for an in-use allocation tool root",
        );
      if (!existing) await runFixedCommand("mount", ["--bind", source, source]);
      // A self-bind on a shared host root initially inherits its peer group.
      // Isolate an interrupted self-bind as well as a newly created one.
      await runFixedCommand("mount", ["--make-private", source]);
      await runFixedCommand("mount", ["--make-shared", source]);
    }
    await this.assertSharedRoot(source, true);
  }

  /**
   * Checks the real host bind exists and has shared propagation.
   * @param source - Exact registered allocation mount directory.
   * @param independent - After preparing a new bind, require its own peer group.
   */
  private async assertSharedRoot(
    source: string,
    independent: boolean = false,
  ): Promise<void> {
    await assertProtectedDirectory(source);
    const mount = allocationRootMount(await this.mounts(), source);
    const group: string | undefined = mount && sharedPeer(mount.root);
    if (!mount || !group || (independent && group === sharedPeer(mount.parent)))
      throw new Error(
        "Tool root is not prepared for host-to-container propagation",
      );
  }

  /**
   * Verifies the exact running workload and the approved dedicated tool bind.
   * @param action - Attach or detach addressing one full Docker ID.
   * @param source - Expected per-allocation host bind source.
   * @returns Engine container facts used for live namespace inspection.
   */
  private async owner(
    action:
      | ToolAction<RuntimeToolPackKind.Attach>
      | ToolAction<RuntimeToolPackKind.Detach>,
    source: string,
  ): Promise<z.infer<typeof containerFacts>> {
    const selected: z.infer<typeof containerFacts> = containerFacts.parse(
      await this.engine.inspectToolPackContainer(action.containerId),
    );
    const mounts = selected.mounts.filter(
      (mount) => mount.Destination === runtimeToolRoot,
    );
    const bind = mounts[0];
    if (
      selected.id !== action.containerId ||
      selected.labels["io.hitchlet.installation"] !== action.installationId ||
      selected.labels["io.hitchlet.runtime"] !== action.runtimeIdentityId ||
      selected.labels["io.hitchlet.allocation"] !== action.allocationId ||
      selected.labels["io.hitchlet.generation"] !== String(action.generation) ||
      selected.labels["io.hitchlet.purpose"] !== "tenant" ||
      selected.labels["io.hitchlet.member"] === "gateway" ||
      mounts.length !== 1 ||
      bind?.Type !== "bind" ||
      bind.Source !== source ||
      bind.Propagation !== "rslave" ||
      bind.RW
    )
      throw new Error(
        "Tool pack target is not the current authorized workload",
      );
    return selected;
  }

  /**
   * Reuses one verified read-only loop mount for the approved digest on this Linux host.
   * @param toolId - Registered package key on this Runtime.
   * @param digest - Administrator-staged ext4 digest.
   * @returns The actual verified host mount facts.
   */
  private async cachePack(toolId: string, digest: string): Promise<Mount> {
    const registry = this.config.packs;
    const digests =
      registry && Object.hasOwn(registry, toolId)
        ? registry[toolId]
        : toolId === legacyRuntimeToolPackId
          ? this.config.vscodeDigests
          : undefined;
    if (!digests?.includes(digest))
      throw new Error("Tool digest is not registered on this Runtime");
    const images: string = join(this.config.directory, "images");
    await assertProtectedDirectory(images);
    const image: string = join(images, `${digest.slice(7)}.ext4`);
    await verifyImage(image, digest);
    const point: string = join(this.config.directory, "cache", digest.slice(7));
    if (!exactMount(await this.mounts(), point)) {
      await mkdir(point, { mode: 0o755, recursive: true });
      await assertProtectedDirectory(point);
      await runFixedCommand("mount", [
        "-t",
        "ext4",
        "-o",
        "loop,ro,noload,nosuid,nodev",
        image,
        point,
      ]);
    }
    const cache: Mount | undefined = exactMount(await this.mounts(), point);
    if (!cache)
      throw new Error("Verified tool cache mount was not visible to the host");
    await this.assertLoopMount(cache, image);
    return cache;
  }

  /**
   * Verifies the cache is the intended read-only backing device.
   * @param mount - Host mount record for the digest cache.
   * @param backing - Immutable disk image corresponding to this digest.
   */
  private async assertLoopMount(mount: Mount, backing: string): Promise<void> {
    if (
      mount.fs !== "ext4" ||
      mount.root !== "/" ||
      !/^\d+:\d+$/u.test(mount.device) ||
      !/^\/dev\/loop\d+$/u.test(mount.source) ||
      !mount.options.includes("ro")
    )
      throw new Error(
        "Tool cache mount is not a read-only loop-backed ext4 filesystem",
      );
    const device: string = `/sys/dev/block/${mount.device}`;
    if (
      (await readFile(join(device, "ro"), "utf8")).trim() !== "1" ||
      (await readFile(join(device, "loop/backing_file"), "utf8")).trim() !==
        backing
    )
      throw new Error(
        "Tool cache loop device does not match the immutable backing image",
      );
  }

  /**
   * Closes a generation after its original owned Docker workloads are gone.
   * @param action - Cleanup command targeting the exact returned allocation.
   * @param marker - Durable returned-generation marker.
   * @param source - Prepared per-environment host root.
   */
  private async release(
    action: ToolAction<RuntimeToolPackKind.Release>,
    marker: string,
    source: string,
  ): Promise<void> {
    if (
      (
        await this.engine.toolPackAllocationContainers(
          action.allocationId,
          action.generation,
        )
      ).length
    )
      throw new Error(
        "Tool root must remain until its Docker containers are absent",
      );
    await writeFile(marker, "returned\n", { mode: 0o600 });
    const children = await readdir(source, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isAbsent(error)) return [];
        throw error;
      },
    );
    if (children.length > 0) await assertProtectedDirectory(source);
    for (const child of children) {
      if (
        !child.isDirectory() ||
        !ToolPackIdSchema.safeParse(child.name).success
      )
        throw new Error("Unexpected entry under the managed tool root");
      const target = join(source, child.name);
      await this.unmountToolBinding(source, target);
      await rmdir(target).catch((error: unknown) => {
        if (!isAbsent(error)) throw error;
      });
    }
    if (allocationRootMount(await this.mounts(), source))
      await this.unmountTarget(source);
    await rmdir(source).catch((error: unknown) => {
      if (!isAbsent(error)) throw error;
    });
    await this.releaseUnusedPacks();
  }

  /**
   * Uses ordinary unmount so a still-busy target remains available for retry.
   * @param path - Exact mount path derived from the protected Runtime root.
   */
  private async unmountTarget(path: string): Promise<void> {
    if (!exactMount(await this.mounts(), path)) return;
    await runFixedCommand("umount", ["--", path]);
    if (exactMount(await this.mounts(), path))
      throw new Error("Tool mount remained after unmount");
  }

  /**
   * Unmounts the scoped child and verifies that any aliases also disappeared.
   * @param source - Verified allocation mount root.
   * @param target - Exact derived path to the tool binding.
   */
  private async unmountToolBinding(
    source: string,
    target: string,
  ): Promise<void> {
    const rows: readonly Mount[] = await this.mounts();
    const binding: Mount | undefined = allocationToolMount(
      rows,
      source,
      target,
    );
    if (!binding) return;
    const cache: Mount | undefined = this.cacheMounts(rows).find(
      (row: Mount): boolean =>
        row.device === binding.device &&
        row.source === binding.source &&
        row.root === binding.root,
    );
    if (!cache || exactMount(rows, cache.point) !== cache)
      throw new Error("Tool binding does not use the host's managed cache");
    await this.assertLoopMount(cache, this.cacheImage(cache));
    await runFixedCommand("umount", ["--", target]);
    if (
      (await this.mounts()).some((row: Mount): boolean => row.point === target)
    )
      throw new Error("Tool mount remained after unmount");
  }

  /** Drops only unreferenced cache mounts. The approved backing images remain available. */
  private async releaseUnusedPacks(): Promise<void> {
    const rows: readonly Mount[] = await this.mounts();
    for (const cache of this.cacheMounts(rows)) {
      if (
        rows.filter((row: Mount): boolean => row.device === cache.device)
          .length === 1
      ) {
        await this.assertLoopMount(cache, this.cacheImage(cache));
        await this.unmountTarget(cache.point);
      }
    }
  }

  /**
   * Discovers measured cache mounts, including digests retired from the allowlist.
   * @param rows - Current host mount facts.
   * @returns Mounts at direct digest paths in the configured cache directory.
   */
  private cacheMounts(rows: readonly Mount[]): readonly Mount[] {
    const directory: string = join(this.config.directory, "cache");
    return rows.filter(
      (row: Mount): boolean =>
        dirname(row.point) === directory &&
        /^[a-f0-9]{64}$/u.test(basename(row.point)),
    );
  }

  /**
   * Maps a digest-based cache mount path back to its staged image path.
   * @param cache - Mount confined to the configured digest cache directory.
   * @returns The corresponding immutable backing image path.
   */
  private cacheImage(cache: Mount): string {
    return join(
      this.config.directory,
      "images",
      `${basename(cache.point)}.ext4`,
    );
  }

  /**
   * Reads host or target container kernel mount facts without running an in-container shell.
   * @param pid - Exact current container root process, or this Runtime process.
   * @returns The selected namespace's mount records.
   */
  private async mounts(
    pid: number | "self" = "self",
  ): Promise<readonly Mount[]> {
    return parseMountInfo(await readFile(`/proc/${pid}/mountinfo`, "utf8"));
  }
}
