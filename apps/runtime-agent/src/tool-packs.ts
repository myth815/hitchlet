import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  utimes,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  ToolPackActivationSchema,
  ToolPackIdSchema,
  ToolPackVersionSchema,
  toolPackMountPath,
  type ToolPackOciSource,
} from "@hitchlet/contracts";
import {
  RuntimeToolPackKind,
  remoteVncToolId,
  remoteDesktopReleasesSchema,
  runtimeToolPackActionSchema,
  runtimeToolPackResultSchema,
  runtimeToolRoot,
  runtimeToolBin,
  runtimeToolCli,
  runtimeToolSessionRoot,
  toolReferenceSchema,
  dockerToolSessionSchema,
  runtimeToolDigestSchema,
  runtimeToolPurposeSchema,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import { z } from "zod";
import {
  assertCommandActive,
  boundedCommandSignal,
  finishCommandCleanup,
  runFixedCommand,
  withCommandDeadline,
} from "./command-exec.js";
import { SystemProfileLocationError, type LocalEngine } from "./engine.js";
import {
  RuntimeSystemProfileSampleSchema,
  type RuntimeSystemProfileRequest,
  type RuntimeSystemProfileSample,
  type RuntimeLeaseProfile,
  type RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import { RuntimeProfiles } from "./runtime-profiles.js";
import { ProfileTerminalStore } from "./profile-terminal-store.js";
import { parseMountInfo } from "./storage.js";
import {
  clearStagedToolEntries,
  createLocalToolServer,
  localToolLaunchPlanSchema,
  validateLocalToolLaunchPlan,
  type RegistryToolRelease,
} from "./local-tool-session.js";
import { ToolRegistry } from "./tool-registry.js";
import {
  attachedToolDiskPaths,
  lockToolDirectory,
  pruneToolDownloads,
  type ToolCachePolicy,
} from "./tool-cache.js";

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
> &
  Partial<
    Pick<
      LocalEngine,
      | "probeTool"
      | "startLeaseProfile"
      | "leaseProfileOoms"
      | "readSystemProfile"
    >
  >;
type ManagedFile = Readonly<{ path: string; digest: string }>;
type SessionPrepare = ToolAction<RuntimeToolPackKind.Prepare> & {
  session: NonNullable<ToolAction<RuntimeToolPackKind.Prepare>["session"]>;
};
type SessionAction = ToolAction<
  | RuntimeToolPackKind.Attach
  | RuntimeToolPackKind.Detach
  | RuntimeToolPackKind.Ready
  | RuntimeToolPackKind.Resolve
>;
type ToolPurpose = z.infer<typeof runtimeToolPurposeSchema>;
const managedFileSchema = z
  .object({ path: z.string().startsWith("/"), digest: runtimeToolDigestSchema })
  .strict();
export const managedCliSchema = z.union([
  managedFileSchema,
  z
    .object({
      diskDigest: runtimeToolDigestSchema,
      digest: runtimeToolDigestSchema,
    })
    .strict(),
]);
const frozenSessionSchema = dockerToolSessionSchema.extend({
  purpose: runtimeToolPurposeSchema.optional(),
  packages: localToolLaunchPlanSchema,
  cli: managedCliSchema,
  muslLoader: managedFileSchema.optional(),
});
const storedSessionSchema = z.union([
  frozenSessionSchema,
  dockerToolSessionSchema,
]);
const cachedActivationSchema = z
  .object({
    version: ToolPackVersionSchema,
    activation: ToolPackActivationSchema,
  })
  .strict();
type StoredSession = z.infer<typeof storedSessionSchema>;

function sessionRequest(spec: StoredSession) {
  const { required, musl, startupDigests, startupManifestDigests } = spec;
  return { required, musl, startupDigests, startupManifestDigests };
}
type Mount = ReturnType<typeof parseMountInfo>[number];
const containerFacts = z.object({
  id: z.string(),
  pid: z.number().int().nonnegative(),
  running: z.boolean(),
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

async function processArguments(pid: number): Promise<readonly string[]> {
  const input = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(
    (error: unknown) => {
      if (isAbsent(error)) return "";
      throw error;
    },
  );
  return input.split("\0");
}

function isToolBootstrap(args: readonly string[]): boolean {
  return args[0] === runtimeToolCli && args[1] === "init";
}

/** Reads the handoff from hitchlet init to the image process, including Docker --init. */
export async function workloadHasStarted(pid: number): Promise<boolean> {
  const args = await processArguments(pid);
  if (!args[0] || isToolBootstrap(args)) return false;
  if (args[1] !== "--" || !isToolBootstrap(args.slice(2))) return true;

  const children = await readFile(
    `/proc/${pid}/task/${pid}/children`,
    "utf8",
  ).catch((error: unknown) => {
    if (isAbsent(error)) return "";
    throw error;
  });
  const processes = await Promise.all(
    children
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .map((child) => processArguments(Number(child))),
  );
  return processes.some((argv) => argv[0]) && !processes.some(isToolBootstrap);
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
 * @param fromReadOnlyMount - Source resides on an already verified immutable mount.
 */
export async function verifyImage(
  file: string,
  digest: string,
  fromReadOnlyMount = false,
): Promise<void> {
  const before = await lstat(file, { bigint: true });
  if (
    !before.isFile() ||
    (!fromReadOnlyMount &&
      (before.uid !== 0n || (before.mode & 0o222n) !== 0n)) ||
    (await realpath(file)) !== file
  )
    throw new Error("Tool package must be an immutable root-owned image");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, {
    signal: boundedCommandSignal(20_000),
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
  private readonly profiles: RuntimeProfiles;
  private pending: Promise<unknown> = Promise.resolve();
  private directoryLock?: FileHandle;
  private readonly downloadPins = new Map<string, number>();
  private readonly sessions = new Map<
    string,
    ReturnType<typeof createLocalToolServer>
  >();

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
      packs: Readonly<Record<string, readonly string[]>>;
      desktops?: z.infer<typeof remoteDesktopReleasesSchema> | undefined;
      registry?: ToolRegistry | undefined;
      cache?: ToolCachePolicy | undefined;
      session?:
        | Readonly<{
            cli: z.infer<typeof managedCliSchema>;
            muslLoader?: ManagedFile | undefined;
            packages: z.input<typeof localToolLaunchPlanSchema>;
          }>
        | undefined;
    }>,
  ) {
    this.profiles = new RuntimeProfiles(
      undefined,
      undefined,
      new ProfileTerminalStore(join(config.directory, "profile-receipts")),
    );
  }

  public async claimDirectory(): Promise<void> {
    if (this.directoryLock) return;
    await assertProtectedDirectory(this.config.directory);
    this.directoryLock = await lockToolDirectory(this.config.directory);
  }

  /** Runs usage-based maintenance on the same queue as pull, mount and release. */
  public startCacheMaintenance(): (() => void) | undefined {
    const policy = this.config.cache;
    if (!policy) return undefined;
    let pending = false;
    const schedule = () => {
      if (pending) return;
      pending = true;
      void this.serialize(async () => {
        await this.profiles.pruneTerminalReceipts().catch(() => {
          process.stderr.write(
            "Runtime profile receipts could not be pruned\n",
          );
        });
        try {
          await this.pruneDownloads(policy);
        } catch {
          process.stderr.write(
            "Docker tool download cache could not be pruned\n",
          );
        } finally {
          pending = false;
        }
      });
    };
    schedule();
    const timer = setInterval(schedule, policy.sweepIntervalSeconds * 1000);
    timer.unref();
    return () => clearInterval(timer);
  }

  private async pruneDownloads(policy: ToolCachePolicy): Promise<void> {
    const root = join(this.config.directory, "downloads");
    if (
      !(await lstat(root).catch((error: unknown) => {
        if (!isAbsent(error)) throw error;
        return undefined;
      }))
    )
      return;
    await this.assertIdentity(this.identity);
    await assertProtectedDirectory(root);
    const inUse = new Set(await attachedToolDiskPaths());
    for (const digest of this.downloadPins.keys())
      inUse.add(join(this.downloadDirectory(digest.slice(7)), "disk.ext4"));
    await pruneToolDownloads(root, policy, inUse, Date.now());
  }

  private pinDownload(digest: string): Promise<() => void> {
    return this.serialize(async () => {
      assertCommandActive();
      this.downloadPins.set(digest, (this.downloadPins.get(digest) ?? 0) + 1);
      return () => {
        const count = this.downloadPins.get(digest) ?? 0;
        if (count <= 1) this.downloadPins.delete(digest);
        else this.downloadPins.set(digest, count - 1);
      };
    });
  }

  /** Reopens the Unix endpoints of prepared allocations after an Agent restart. */
  public async restoreSessions(): Promise<void> {
    const allocations = join(this.config.directory, "allocations");
    const entries = await readdir(allocations, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isAbsent(error)) return [];
        throw error;
      },
    );
    for (const entry of entries) {
      const match = /^([a-zA-Z0-9_-]{1,128})-([1-9]\d*)$/u.exec(entry.name);
      if (!entry.isDirectory() || !match?.[1]) continue;
      const source = join(allocations, entry.name);
      try {
        const spec = await this.storedSession(source);
        if (!spec) continue;
        await this.execute({
          ...this.identity,
          kind: RuntimeToolPackKind.Prepare,
          requestId: randomUUID(),
          allocationId: match[1],
          generation: Number(match[2]),
          ...("purpose" in spec && spec.purpose === "validation"
            ? { purpose: "validation" }
            : {}),
          session: sessionRequest(spec),
        });
      } catch {
        process.stderr.write(
          "A managed Docker tool session could not be restored\n",
        );
      }
    }
    await this.serialize(() =>
      withCommandDeadline(Date.now() + 25_000, async () => {
        try {
          await this.assertIdentity(this.identity);
          await this.releaseUnusedPacks();
        } catch {
          process.stderr.write("Docker tool cache recovery could not run\n");
        }
      }),
    );
  }

  /**
   * Applies a plant-and-observe action using fixed host commands and actual mount facts.
   * @param action - Controller action bound to one Runtime and allocation generation.
   * @returns Verified state after applying or reading back any existing action.
   */
  public execute(input: RuntimeToolPackAction): Promise<RuntimeToolPackResult> {
    const action = runtimeToolPackActionSchema.parse(input);
    if (
      action.kind === RuntimeToolPackKind.Ready ||
      action.kind === RuntimeToolPackKind.Resolve ||
      ((action.kind === RuntimeToolPackKind.Attach ||
        action.kind === RuntimeToolPackKind.Detach) &&
        action.version === undefined)
    )
      return this.sessionAction(action);
    return this.enqueue(action);
  }

  /** Resolves the source-managed profile disk and runs its fixed native sampling command. */
  public sampleSystem(
    input: RuntimeSystemProfileRequest,
  ): Promise<RuntimeSystemProfileSample> {
    return this.serialize(async () => {
      this.assertRuntimeIdentity(input);
      if (process.platform !== "linux" || !this.engine.readSystemProfile)
        throw new SystemProfileLocationError();
      try {
        await this.assertNativeMountContext();
      } catch {
        throw new SystemProfileLocationError();
      }
      const release = input.release;
      const source = {
        repository: release.repository,
        manifestDigest: release.manifestDigest,
      };
      const registry = new ToolRegistry(
        { origin: release.origin, releases: {} },
        fetch,
        input.credential,
      );
      const cache = join(this.config.directory, "cache");
      await mkdir(cache, { mode: 0o700, recursive: true });
      await assertProtectedDirectory(cache);
      const directory = await this.prepareDownloadDirectory(release.diskDigest);
      const declaration = await registry.declaration(
        release.diskDigest,
        source,
        directory,
      );
      if (
        declaration.name !== "system-profile" ||
        declaration.activation?.commands["hitchlet-system-profile"]?.path !==
          "bin/hitchlet-system-profile"
      )
        throw new Error(
          "The selected release does not provide the Hitchlet profile command",
        );
      const pack = await this.cachePack(
        "system-profile",
        release.diskDigest,
        true,
        source,
        registry,
      );
      const binary = join(pack.point, "bin", "hitchlet-system-profile");
      const file = await lstat(binary);
      if (!file.isFile() || (await realpath(binary)) !== binary)
        throw new Error("The profile command leaves the verified tool disk");
      const sample = RuntimeSystemProfileSampleSchema.parse(
        JSON.parse(await this.engine.readSystemProfile(binary, input.scope)),
      );
      if ((sample.pid !== undefined) !== (input.scope === "engine"))
        throw new Error("Native sample does not match the selected resource");
      return sample;
    });
  }

  /** Reconciles the collector through the existing owned workload and tool mount. */
  public async profile(
    input: RuntimeLeaseProfile,
    boundedClock = false,
  ): Promise<RuntimeLeaseProfileReceipt> {
    const {
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      allocationId,
      generation,
      containerId,
    } = input;
    const target = {
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      allocationId,
      generation,
      containerId,
    };
    this.assertRuntimeIdentity(target);
    const source = join(
      this.config.directory,
      "allocations",
      allocationDirectoryName({
        ...target,
        kind: RuntimeToolPackKind.Ready,
        requestId: input.sessionId,
      }),
    );
    return this.profiles.reconcile(
      input,
      {
        prepare: () => this.assertIdentity(target),
        start: async (streamId) => {
          if (!this.engine.startLeaseProfile)
            throw new Error("Workload profiling is unavailable");
          await this.owner(target, source);
          const tool = {
            ...target,
            toolId: "profile",
            requestId: randomUUID(),
          };
          const release = await this.sessionAction({
            ...tool,
            kind: RuntimeToolPackKind.Resolve,
          });
          if (release.kind !== RuntimeToolPackKind.Resolve || !release.release)
            throw new Error("The Lease has no published profile tool");
          await this.sessionAction({
            ...tool,
            kind: RuntimeToolPackKind.Attach,
            digest: release.release.digest,
          });
          await this.engine.startLeaseProfile(containerId, streamId);
        },
        readOoms: async (fromMs, untilMs) => {
          if (!this.engine.leaseProfileOoms)
            throw new Error("Workload profiling is unavailable");
          const wall = Date.now();
          return this.engine.leaseProfileOoms(
            containerId,
            fromMs,
            untilMs ?? wall,
            (untilMs ?? wall) > wall,
          );
        },
        isRunning: async () => {
          const ids = await this.engine.toolPackAllocationContainers(
            allocationId,
            generation,
          );
          if (!ids.includes(containerId)) return false;
          const { running } = z
            .object({ running: z.boolean() })
            .parse(await this.engine.inspectToolPackContainer(containerId));
          return running;
        },
      },
      boundedClock,
    );
  }

  private enqueue(
    action: RuntimeToolPackAction,
  ): Promise<RuntimeToolPackResult> {
    return this.serialize(this.run.bind(this, action));
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.pending.then(work, work);
    this.pending = run;
    return run;
  }

  private async storedSession(
    source: string,
  ): Promise<z.infer<typeof storedSessionSchema> | undefined> {
    const contents = await readFile(
      join(source, ".hitchlet", "session.json"),
      "utf8",
    ).catch((error: unknown) => {
      if (isAbsent(error)) return undefined;
      throw error;
    });
    return contents === undefined
      ? undefined
      : storedSessionSchema.parse(JSON.parse(contents));
  }

  private async sessionAction(
    action: SessionAction,
  ): Promise<RuntimeToolPackResult> {
    if (
      action.kind !== RuntimeToolPackKind.Ready &&
      action.toolId === remoteVncToolId
    )
      return this.enqueue(action);
    await this.assertIdentity(action);
    const source = join(
      this.config.directory,
      "allocations",
      allocationDirectoryName(action),
    );
    const spec = await this.storedSession(source);
    if (!spec) return this.enqueue(action);
    const purpose =
      "purpose" in spec && spec.purpose === "validation"
        ? "validation"
        : "tenant";
    if (purpose !== "tenant" && action.kind !== RuntimeToolPackKind.Ready)
      throw new Error(
        "Controller tool activation requires a tenant allocation",
      );
    await this.assertSharedRoot(source);
    const owner = await this.owner(action, source, purpose);
    if (!this.sessions.has(source)) {
      await this.enqueue({
        ...this.identity,
        kind: RuntimeToolPackKind.Prepare,
        requestId: randomUUID(),
        allocationId: action.allocationId,
        generation: action.generation,
        ...(purpose === "validation" ? { purpose } : {}),
        session: sessionRequest(spec),
      });
    }
    const server = this.sessions.get(source);
    if (!server) throw new Error("Managed tool session is unavailable");
    if (action.kind === RuntimeToolPackKind.Resolve)
      return runtimeToolPackResultSchema.parse({
        ...action,
        managed: true,
        release: server.resolveRelease(action.toolId),
      });
    if (action.kind === RuntimeToolPackKind.Ready) {
      const started = await readFile(
        join(source, ".hitchlet", "started"),
        "utf8",
      ).catch((error: unknown) => {
        if (isAbsent(error)) return "";
        throw error;
      });
      const ready =
        started === JSON.stringify([owner.id, owner.pid, owner.startedAt]) &&
        (await server.startupReady(owner.id)) &&
        (await workloadHasStarted(owner.pid));
      const current = await this.owner(action, source, purpose);
      return runtimeToolPackResultSchema.parse({
        ...action,
        ready:
          ready &&
          current.pid === owner.pid &&
          current.startedAt === owner.startedAt,
      });
    }
    if (action.kind === RuntimeToolPackKind.Attach)
      return await server.mountForLease(action.toolId, action);
    await server.unmountForLease(action.toolId, action);
    return runtimeToolPackResultSchema.parse(action);
  }

  /**
   * Gives each serialized action an execution budget including disk verification.
   * @param input - Runtime command to execute.
   * @returns Verified state of the requested action.
   */
  private run(input: RuntimeToolPackAction): Promise<RuntimeToolPackResult> {
    return withCommandDeadline(
      Date.now() + 25_000,
      this.apply.bind(this, input),
    );
  }

  /** Checks the configured owner before reading a local profile receipt. */
  private assertRuntimeIdentity(action: ToolIdentity): void {
    if (
      action.installationId !== this.identity.installationId ||
      action.runtimeIdentityId !== this.identity.runtimeIdentityId ||
      action.nativeEngineId !== this.identity.nativeEngineId
    )
      throw new Error("Tool Runtime identity mismatch");
  }

  /** Confirms the local engine and mount namespace before native operations. */
  private async assertIdentity(action: ToolIdentity): Promise<void> {
    this.assertRuntimeIdentity(action);
    if ((await this.engine.assertEngine()) !== action.nativeEngineId)
      throw new Error("Tool Runtime identity mismatch");
    await this.assertNativeMountContext();
  }

  private async assertNativeMountContext(): Promise<void> {
    if (
      process.platform !== "linux" ||
      process.geteuid?.() !== 0 ||
      (await readlink("/proc/self/ns/mnt")) !==
        (await readlink("/proc/1/ns/mnt"))
    )
      throw new Error("Tool-pack mounts require the native Linux host Runtime");
  }

  private async apply(
    action: RuntimeToolPackAction,
  ): Promise<RuntimeToolPackResult> {
    await this.assertIdentity(action);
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
      const loader = action.session
        ? await this.openSession({ ...action, session: action.session }, source)
        : undefined;
      return runtimeToolPackResultSchema.parse({
        ...action,
        rootSource: source,
        ...(loader ? { loader } : {}),
      });
    }
    if (action.kind === RuntimeToolPackKind.Ready)
      return runtimeToolPackResultSchema.parse({ ...action, ready: false });
    if (action.kind === RuntimeToolPackKind.Resolve) {
      await this.owner(action, source);
      const digest =
        action.toolId === remoteVncToolId
          ? this.config.packs[remoteVncToolId]?.[0]
          : undefined;
      const desktopReleases =
        action.toolId === remoteVncToolId
          ? { ...(digest ? { basic: digest } : {}), ...this.config.desktops }
          : undefined;
      return runtimeToolPackResultSchema.parse({
        ...action,
        managed: action.toolId === remoteVncToolId,
        release: digest ? { version: "1", digest } : null,
        ...(desktopReleases ? { desktopReleases } : {}),
      });
    }
    const toolId: string = action.toolId;
    const mountPath: string = toolPackMountPath(toolId, action.version);
    const target: string = join(source, basename(mountPath));
    await this.assertSharedRoot(source);
    const spec =
      action.version === undefined
        ? undefined
        : await this.storedSession(source);
    const purpose =
      spec && "purpose" in spec && spec.purpose === "validation"
        ? "validation"
        : "tenant";
    const desktopDetach =
      action.kind === RuntimeToolPackKind.Detach && toolId === remoteVncToolId;
    const before = await this.owner(action, source, purpose, desktopDetach);
    const manifest = frozenSessionSchema.safeParse(spec);
    const frozen =
      manifest.success && Object.hasOwn(manifest.data.packages, toolId)
        ? manifest.data.packages[toolId]
        : undefined;
    const verifyGuestUnmount = async () => {
      const after = await this.owner(action, source, purpose, desktopDetach);
      if (!after.running) return;
      if (
        (before.running &&
          (before.pid !== after.pid || before.startedAt !== after.startedAt)) ||
        exactMount(await this.mounts(after.pid), mountPath)
      )
        throw new Error(
          "Tool pack detach is not visible in the original container",
        );
    };
    if (action.kind === RuntimeToolPackKind.Detach) {
      if (!(await this.unmountToolBinding(source, target, verifyGuestUnmount)))
        await this.reclaimApprovedCaches(
          toolId,
          action.version,
          manifest.success ? manifest.data.packages : undefined,
        );
      return runtimeToolPackResultSchema.parse(action);
    }
    const release =
      frozen && "releases" in frozen
        ? frozen.releases.find(
            ({ version, digest }) =>
              version === action.version && digest === action.digest,
          )
        : undefined;
    if (spec && !release && toolId !== remoteVncToolId)
      throw new Error("Tool digest is outside the frozen allocation");
    const sourceRef =
      release && "source" in release ? release.source : undefined;
    const cached = await this.cachePack(
      toolId,
      action.digest,
      release !== undefined,
      sourceRef,
    );
    let bindAttempted = false;
    try {
      assertCommandActive();
      const current = await this.owner(action, source, purpose);
      if (before.pid !== current.pid || before.startedAt !== current.startedAt)
        throw new Error("Tool target changed while preparing the package");
      const created = !allocationToolMount(await this.mounts(), source, target);
      if (created) {
        await mkdir(target, { mode: 0o755, recursive: true });
        await assertProtectedDirectory(target);
        bindAttempted = true;
        await runFixedCommand("mount", ["--bind", cached.point, target]);
      }
      const after = await this.owner(action, source, purpose);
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
      assertCommandActive();
      return runtimeToolPackResultSchema.parse({
        ...action,
        ...(action.version === undefined ? {} : { created }),
        mount: {
          id: mounted.id,
          device: mounted.device,
          source: mounted.source,
          target: mountPath,
          filesystem: "ext4",
          readOnly: true,
        },
      });
    } catch (error) {
      await this.reclaimFailedAttachment(
        cached.point,
        bindAttempted ? { source, target, verifyGuestUnmount } : undefined,
      );
      throw error;
    }
  }

  private async openSession(
    action: SessionPrepare,
    source: string,
  ): Promise<string | undefined> {
    if (!this.engine.probeTool)
      throw new Error("Managed tool CLI is unavailable");
    const state = join(source, basename(runtimeToolSessionRoot));
    const previousSpec = await this.storedSession(source);
    const purpose = action.purpose ?? "tenant";
    const previousPurpose =
      previousSpec &&
      "purpose" in previousSpec &&
      previousSpec.purpose === "validation"
        ? "validation"
        : "tenant";
    const requested = {
      ...action.session,
      musl: action.session.musl === true,
    };
    const samePins = (field: "startupDigests" | "startupManifestDigests") =>
      JSON.stringify(Object.entries(previousSpec?.[field] ?? {}).sort()) ===
      JSON.stringify(Object.entries(requested[field] ?? {}).sort());
    if (
      previousSpec &&
      (previousPurpose !== purpose ||
        (previousSpec.musl === true) !== requested.musl ||
        JSON.stringify(previousSpec.required) !==
          JSON.stringify(requested.required) ||
        !samePins("startupDigests") ||
        !samePins("startupManifestDigests"))
    )
      throw new Error("Tool session differs from its frozen allocation");
    const frozen =
      previousSpec && "packages" in previousSpec
        ? previousSpec
        : this.freezeSession(requested, purpose);
    const loader = action.session.musl
      ? process.arch === "arm64"
        ? "ld-musl-aarch64.so.1"
        : process.arch === "x64"
          ? "ld-musl-x86_64.so.1"
          : undefined
      : undefined;
    if (action.session.musl && (!loader || !frozen.muslLoader))
      throw new Error("The selected Runtime has no approved musl loader");
    const probe = this.engine.probeTool.bind(this.engine);
    await mkdir(join(state, "bin"), { mode: 0o755, recursive: true });
    await assertProtectedDirectory(join(state, "bin"));
    const frozenBefore = previousSpec && "packages" in previousSpec;
    if (!frozenBefore && loader && frozen.muslLoader)
      await verifyImage(frozen.muslLoader.path, frozen.muslLoader.digest);
    await this.installCli(
      frozen.cli,
      join(state, "bin", basename(runtimeToolCli)),
      previousSpec === undefined,
    );
    if (loader && frozen.muslLoader)
      await this.installSessionFile(
        frozen.muslLoader,
        join(state, loader),
        previousSpec === undefined,
      );
    if (!frozenBefore) {
      const temporary = join(state, "session." + randomUUID());
      try {
        await writeFile(temporary, JSON.stringify(frozen), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporary, join(state, "session.json"));
      } finally {
        await rm(temporary, { force: true });
      }
    }
    if (this.sessions.has(source)) return loader;
    await clearStagedToolEntries(join(state, "bin"));
    for (const [name, family] of Object.entries(frozen.packages)) {
      if (!("releases" in family))
        throw new Error("Expected versioned release mapping");
      const target = `.hitchlet/views/${name}@${family.defaultVersion}`;
      const alias = join(source, name);
      try {
        await symlink(target, alias);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== "EEXIST" ||
          (await readlink(alias)) !== target
        )
          throw error;
      }
    }
    const socket = join(state, "control.sock");
    const previous = await lstat(socket).catch((error: unknown) => {
      if (isAbsent(error)) return undefined;
      throw error;
    });
    if (previous) {
      if (!previous.isSocket())
        throw new Error("Unexpected tool session endpoint");
      await rm(socket);
    }
    const active = async () => {
      const ids = await this.engine.toolPackAllocationContainers(
        action.allocationId,
        action.generation,
      );
      const owners = (
        await Promise.all(
          ids.map((containerId) =>
            this.owner({ ...action, containerId }, source, purpose).catch(
              () => undefined,
            ),
          ),
        )
      ).filter((owner) => owner !== undefined);
      if (owners.length !== 1 || !owners[0])
        throw new Error("Tool session workload is not active");
      return owners[0];
    };
    const server = createLocalToolServer(this, {
      scope: async () => ({
        installationId: action.installationId,
        runtimeIdentityId: action.runtimeIdentityId,
        nativeEngineId: action.nativeEngineId,
        allocationId: action.allocationId,
        generation: action.generation,
        containerId: (await active()).id,
      }),
      inspect: active,
      reportProfile: (raw) =>
        this.profiles.report(action.allocationId, action.generation, raw),
      packages: frozen.packages,
      root: source,
      probe,
      prepareImage: (digest, sourceRef) =>
        this.serialize(async () => {
          assertCommandActive();
          await this.ensureImage(digest, sourceRef);
        }),
      pinImage: (digest) => this.pinDownload(digest),
      loadActivation: (release, fetch) =>
        this.loadActivation(state, release, fetch),
      bin: join(state, "bin"),
      guestBin: runtimeToolBin,
      guestCli: runtimeToolCli,
      startup: {
        required: frozen.required,
        verify: (containerId, toolId, version, digest) =>
          this.verifySessionMount(
            { ...action, containerId },
            source,
            toolId,
            version,
            digest,
          ),
        confirm: async (containerId) => {
          const owner = await this.owner(
            { ...action, containerId },
            source,
            purpose,
          );
          await writeFile(
            join(state, "started"),
            JSON.stringify([owner.id, owner.pid, owner.startedAt]),
            { mode: 0o600 },
          );
        },
      },
    });
    await server.recoverEntries();
    const socketDirectory = await open(state, "r");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(
          `/proc/self/fd/${socketDirectory.fd}/control.sock`,
          () => {
            server.off("error", reject);
            resolve();
          },
        );
      });
    } catch (error) {
      await socketDirectory.close();
      throw error;
    }
    server.once("close", () => {
      void socketDirectory.close();
    });
    try {
      await chmod(socket, 0o666);
      this.sessions.set(source, server);
    } catch (error) {
      server.close();
      throw error;
    }
    return loader;
  }

  private freezeSession(
    session: SessionPrepare["session"],
    purpose: ToolPurpose,
  ): z.infer<typeof frozenSessionSchema> {
    const config = this.config.session;
    if (!config) throw new Error("Managed tool CLI is unavailable");
    if (
      "diskDigest" in config.cli &&
      !this.config.packs.hitchlet?.includes(config.cli.diskDigest)
    )
      throw new Error("Managed CLI disk is outside the approved tool registry");
    const packages = Object.fromEntries(
      Object.entries(config.packages).map(([name, pack]) => {
        const releases = "releases" in pack ? pack.releases : [pack];
        for (const release of releases) {
          if (
            ("source" in release
              ? !this.config.registry
              : release.probe === undefined) ||
            !this.config.packs[name]?.includes(release.digest)
          )
            throw new Error(
              "Managed tool release needs an approved disk and an execution probe",
            );
        }
        return [
          name,
          {
            defaultVersion:
              "releases" in pack ? pack.defaultVersion : pack.version,
            releases,
          },
        ];
      }),
    );
    const explicit = new Set<string>();
    for (const reference of session.required) {
      const [name, version] = toolReferenceSchema.parse(reference).split("@");
      const family =
        name && Object.hasOwn(packages, name) ? packages[name] : undefined;
      if (
        !name ||
        !family?.releases.some(
          (pack) => pack.version === (version ?? family.defaultVersion),
        )
      )
        throw new Error(
          "A required startup tool is not approved on this Runtime",
        );
      if (version && !explicit.has(name)) {
        family.defaultVersion = version;
        explicit.add(name);
      }
    }
    for (const [reference, digest] of Object.entries(
      session.startupDigests ?? {},
    )) {
      const [name, version] = reference.split("@");
      const family =
        name && Object.hasOwn(packages, name) ? packages[name] : undefined;
      const release = family?.releases.find(
        (pack) => pack.version === (version ?? family.defaultVersion),
      );
      if (!session.required.includes(reference) || release?.digest !== digest)
        throw new Error(
          "A required startup tool differs from its frozen digest",
        );
    }
    for (const [reference, manifestDigest] of Object.entries(
      session.startupManifestDigests ?? {},
    )) {
      const [name, version] = reference.split("@");
      const family =
        name && Object.hasOwn(packages, name) ? packages[name] : undefined;
      const release = family?.releases.find(
        (pack) => pack.version === (version ?? family.defaultVersion),
      );
      if (
        !session.required.includes(reference) ||
        !release ||
        !("source" in release) ||
        release.source.manifestDigest !== manifestDigest
      )
        throw new Error(
          "A required startup tool differs from its frozen OCI manifest",
        );
    }
    return frozenSessionSchema.parse({
      ...session,
      purpose,
      packages: validateLocalToolLaunchPlan(packages),
      cli: config.cli,
      muslLoader: config.muslLoader,
    });
  }

  private async verifySessionMount(
    action: SessionPrepare & { containerId: string },
    source: string,
    toolId: string,
    version: string,
    digest: string,
  ): Promise<boolean> {
    const purpose = action.purpose ?? "tenant";
    const before = await this.owner(action, source, purpose);
    const path = toolPackMountPath(toolId, version);
    const rows = await this.mounts();
    const host = allocationToolMount(
      rows,
      source,
      join(source, basename(path)),
    );
    const cache = exactMount(
      rows,
      join(this.config.directory, "cache", digest.slice(7)),
    );
    if (!cache || !host) return false;
    const namespace = await this.mounts(before.pid);
    const root = exactMount(namespace, runtimeToolRoot);
    const guest = exactMount(namespace, path);
    if (
      !guest ||
      !root ||
      !root.options.includes("ro") ||
      guest.parentId !== root.id ||
      [host, guest].some(
        (mount) =>
          mount.device !== cache.device ||
          mount.source !== cache.source ||
          mount.root !== cache.root ||
          mount.fs !== "ext4" ||
          !mount.options.includes("ro"),
      )
    )
      return false;
    await this.assertLoopMount(cache);
    const current = await this.owner(action, source, purpose);
    return current.pid === before.pid && current.startedAt === before.startedAt;
  }

  private async installSessionFile(
    file: ManagedFile,
    target: string,
    replaceUncommitted: boolean,
    fromReadOnlyMount = false,
  ): Promise<void> {
    if (
      !replaceUncommitted &&
      (await lstat(target).catch((error: unknown) => {
        if (!isAbsent(error)) throw error;
      }))
    ) {
      await verifyImage(target, file.digest);
      return;
    }
    await verifyImage(file.path, file.digest, fromReadOnlyMount);
    const temporary = target + "." + randomUUID();
    try {
      await pipeline(
        createReadStream(file.path),
        createWriteStream(temporary, { flags: "wx", mode: 0o500 }),
        { signal: boundedCommandSignal(20_000) },
      );
      await chmod(temporary, 0o555);
      await verifyImage(temporary, file.digest);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async installCli(
    cli: z.infer<typeof managedCliSchema>,
    target: string,
    replaceUncommitted: boolean,
  ): Promise<void> {
    if ("path" in cli)
      return this.installSessionFile(cli, target, replaceUncommitted);
    if (!replaceUncommitted) {
      try {
        await verifyImage(target, cli.digest);
        return;
      } catch (error) {
        if (!isAbsent(error)) throw error;
      }
    }
    const cache = await this.cachePack("hitchlet", cli.diskDigest, true);
    try {
      await this.installSessionFile(
        { path: join(cache.point, "bin", "hitchlet"), digest: cli.digest },
        target,
        replaceUncommitted,
        true,
      );
    } finally {
      await this.releaseUnusedPacks(new Set([cache.point]));
    }
  }

  private async loadActivation(
    state: string,
    release: RegistryToolRelease,
    fetch: boolean,
  ) {
    const { digest, source, version } = release;
    const cached = join(
      state,
      `activation.${digest.slice(7)}.${source.manifestDigest.slice(7)}.json`,
    );
    try {
      const saved = cachedActivationSchema.parse(
        JSON.parse(await readFile(cached, "utf8")),
      );
      if (saved.version !== version)
        throw new Error(
          "The cached activation belongs to another tool version",
        );
      return saved.activation;
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
    if (!fetch) return undefined;
    const declaration = await this.serialize(async () => {
      assertCommandActive();
      const registry = this.config.registry;
      if (!registry) return undefined;
      const directory = this.config.cache
        ? await this.prepareDownloadDirectory(digest)
        : undefined;
      return registry.declaration(digest, source, directory);
    });
    if (!declaration?.activation || declaration.version !== version)
      throw new Error("The pinned tool release has no matching activation");
    const temporary = cached + "." + randomUUID();
    try {
      await writeFile(
        temporary,
        JSON.stringify({ version, activation: declaration.activation }),
        {
          flag: "wx",
          mode: 0o600,
        },
      );
      await rename(temporary, cached);
    } finally {
      await rm(temporary, { force: true });
    }
    return declaration.activation;
  }

  private async ensureImage(
    digest: string,
    source?: ToolPackOciSource,
    registry: ToolRegistry | undefined = this.config.registry,
  ): Promise<string> {
    const images = join(this.config.directory, "images");
    await mkdir(images, { mode: 0o700, recursive: true });
    await assertProtectedDirectory(images);
    const path = join(images, digest.slice(7) + ".ext4");
    try {
      await verifyImage(path, digest);
      return path;
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
    const directory = this.downloadDirectory(digest.slice(7));
    const download = join(directory, "disk.ext4");
    try {
      await assertProtectedDirectory(directory);
      await verifyImage(download, digest);
    } catch (error) {
      if (!isAbsent(error) || !registry) throw error;
      await this.prepareDownloadDirectory(digest);
      await registry.download(digest, download, source, directory);
      await verifyImage(download, digest);
    }
    const now = new Date();
    await utimes(directory, now, now);
    return download;
  }

  private async prepareDownloadDirectory(digest: string): Promise<string> {
    const directory = this.downloadDirectory(digest.slice(7));
    await mkdir(directory, { mode: 0o700, recursive: true });
    await assertProtectedDirectory(directory);
    const now = new Date();
    await utimes(directory, now, now);
    return directory;
  }

  private downloadDirectory(hex: string): string {
    return join(this.config.directory, "downloads", hex);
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
    action: Pick<
      RuntimeToolPackAction,
      "installationId" | "runtimeIdentityId" | "allocationId" | "generation"
    > & { containerId: string },
    source: string,
    purpose: ToolPurpose = "tenant",
    allowStopped = false,
  ): Promise<z.infer<typeof containerFacts>> {
    const selected: z.infer<typeof containerFacts> = containerFacts.parse(
      await this.engine.inspectToolPackContainer(action.containerId),
    );
    const mounts = selected.mounts.filter(
      (mount) => mount.Destination === runtimeToolRoot,
    );
    const bind = mounts[0];
    if (
      (selected.running
        ? selected.pid === 0
        : !allowStopped || selected.pid !== 0) ||
      selected.id !== action.containerId ||
      selected.labels["io.hitchlet.installation"] !== action.installationId ||
      selected.labels["io.hitchlet.runtime"] !== action.runtimeIdentityId ||
      selected.labels["io.hitchlet.allocation"] !== action.allocationId ||
      selected.labels["io.hitchlet.generation"] !== String(action.generation) ||
      selected.labels["io.hitchlet.purpose"] !== purpose ||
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
  private async cachePack(
    toolId: string,
    digest: string,
    pinned = false,
    source?: ToolPackOciSource,
    sourceRegistry?: ToolRegistry,
  ): Promise<Mount> {
    const registry = this.config.packs;
    const digests = Object.hasOwn(registry, toolId)
      ? registry[toolId]
      : undefined;
    const desktopRegistered =
      toolId === remoteVncToolId &&
      Object.values(this.config.desktops ?? {}).includes(digest);
    if (!pinned && !digests?.includes(digest) && !desktopRegistered)
      throw new Error("Tool digest is not registered on this Runtime");
    const point: string = join(this.config.directory, "cache", digest.slice(7));
    let loopAttempted = false;
    try {
      const existing = exactMount(await this.mounts(), point);
      const image = existing
        ? await this.assertLoopMount(existing)
        : await this.ensureImage(digest, source, sourceRegistry);
      if (existing) {
        await verifyImage(image, digest);
        if (
          image === join(this.downloadDirectory(digest.slice(7)), "disk.ext4")
        ) {
          const now = new Date();
          await utimes(dirname(image), now, now);
        }
      } else {
        await mkdir(point, { mode: 0o755, recursive: true });
        await assertProtectedDirectory(point);
        loopAttempted = true;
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
        throw new Error(
          "Verified tool cache mount was not visible to the host",
        );
      await this.assertLoopMount(cache, image);
      assertCommandActive();
      return cache;
    } catch (error) {
      if (loopAttempted) await this.reclaimFailedAttachment(point);
      throw error;
    }
  }

  private async reclaimFailedAttachment(
    cache: string,
    binding?: {
      source: string;
      target: string;
      verifyGuestUnmount: () => Promise<void>;
    },
  ): Promise<void> {
    await finishCommandCleanup(() =>
      withCommandDeadline(Date.now() + 5_000, async () => {
        if (binding)
          await this.unmountToolBinding(
            binding.source,
            binding.target,
            binding.verifyGuestUnmount,
          );
        await this.releaseUnusedPacks(new Set([cache]));
      }),
    ).catch(() => {
      process.stderr.write(
        "Docker tool attachment rollback could not be confirmed\n",
      );
    });
  }

  /**
   * Verifies the cache is the intended read-only backing device.
   * @param mount - Host mount record for the digest cache.
   * @param backing - Immutable disk image corresponding to this digest.
   * @param retiring - Whether this operation only removes an existing mount.
   */
  private async assertLoopMount(
    mount: Mount,
    backing?: string,
    retiring = false,
  ): Promise<string> {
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
    const backingFile = (
      await readFile(join(device, "loop/backing_file"), "utf8")
    ).trim();
    const actual = retiring
      ? backingFile.replace(/ \(deleted\)$/u, "")
      : backingFile;
    const hex = basename(mount.point);
    const expected =
      backing === undefined
        ? [
            join(this.config.directory, "images", hex + ".ext4"),
            join(this.downloadDirectory(hex), "disk.ext4"),
          ]
        : [backing];
    if (
      (await readFile(join(device, "ro"), "utf8")).trim() !== "1" ||
      !expected.includes(actual)
    )
      throw new Error(
        "Tool cache loop device does not match the immutable backing image",
      );
    return actual;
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
    this.profiles.close(action.allocationId, action.generation);
    const children = await readdir(source, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (isAbsent(error)) return [];
        throw error;
      },
    );
    if (children.length > 0) await assertProtectedDirectory(source);
    const sessionDirectory = children.find(
      (child) =>
        child.isDirectory() && child.name === basename(runtimeToolSessionRoot),
    );
    const manifest = sessionDirectory
      ? frozenSessionSchema.safeParse(
          await this.storedSession(source).catch(() => undefined),
        )
      : undefined;
    if (sessionDirectory) {
      const session = this.sessions.get(source);
      session?.close();
      session?.closeAllConnections();
      this.sessions.delete(source);
    }
    for (const child of children) {
      if (
        child.isSymbolicLink() &&
        ToolPackIdSchema.safeParse(child.name).success
      ) {
        const alias = join(source, child.name);
        const prefix = `.hitchlet/views/${child.name}@`;
        const target = await readlink(alias);
        if (
          !target.startsWith(prefix) ||
          !ToolPackVersionSchema.safeParse(target.slice(prefix.length)).success
        )
          throw new Error("Unexpected alias under the managed tool root");
        await rm(alias);
        continue;
      }
      if (child === sessionDirectory) continue;
      const [tool, version, extra] = child.name.split("@");
      if (
        !child.isDirectory() ||
        !ToolPackIdSchema.safeParse(tool).success ||
        (version !== undefined &&
          !ToolPackVersionSchema.safeParse(version).success) ||
        extra !== undefined
      )
        throw new Error("Unexpected entry under the managed tool root");
      const target = join(source, child.name);
      if (!(await this.unmountToolBinding(source, target)))
        await this.reclaimApprovedCaches(
          ToolPackIdSchema.parse(tool),
          version,
          manifest?.success ? manifest.data.packages : undefined,
        );
      await rmdir(target).catch((error: unknown) => {
        if (!isAbsent(error)) throw error;
      });
    }
    if (sessionDirectory)
      await rm(join(source, sessionDirectory.name), {
        recursive: true,
        force: true,
      });
    if (allocationRootMount(await this.mounts(), source))
      await this.unmountTarget(source);
    await rmdir(source).catch((error: unknown) => {
      if (!isAbsent(error)) throw error;
    });
  }

  private async reclaimApprovedCaches(
    toolId: string,
    version: string | undefined,
    packages: z.infer<typeof localToolLaunchPlanSchema> | undefined,
  ): Promise<void> {
    const family =
      packages && Object.hasOwn(packages, toolId)
        ? packages[toolId]
        : undefined;
    const registered =
      family && "releases" in family
        ? family.releases
            .filter((release) => release.version === version)
            .map(({ digest }) => digest)
        : Object.hasOwn(this.config.packs, toolId)
          ? (this.config.packs[toolId] ?? [])
          : [];
    const approved =
      toolId === remoteVncToolId
        ? [...registered, ...Object.values(this.config.desktops ?? {})]
        : registered;
    if (approved.length)
      await this.releaseUnusedPacks(
        new Set(
          approved.map((digest) =>
            join(this.config.directory, "cache", digest.slice(7)),
          ),
        ),
      );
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
    verifyGuestUnmount?: () => Promise<void>,
  ): Promise<boolean> {
    const rows: readonly Mount[] = await this.mounts();
    const binding: Mount | undefined = allocationToolMount(
      rows,
      source,
      target,
    );
    if (!binding) {
      await verifyGuestUnmount?.();
      return false;
    }
    const cache: Mount | undefined = this.cacheMounts(rows).find(
      (row: Mount): boolean =>
        row.device === binding.device &&
        row.source === binding.source &&
        row.root === binding.root,
    );
    if (!cache || exactMount(rows, cache.point) !== cache)
      throw new Error("Tool binding does not use the host's managed cache");
    await this.assertLoopMount(cache, undefined, true);
    let verified = false;
    try {
      await runFixedCommand("umount", ["--", target]);
      if (
        (await this.mounts()).some(
          (row: Mount): boolean => row.point === target,
        )
      )
        throw new Error("Tool mount remained after unmount");
      await verifyGuestUnmount?.();
      verified = true;
    } finally {
      // The kernel may have removed the binding even when its reply was lost.
      await finishCommandCleanup(() =>
        withCommandDeadline(Date.now() + 5_000, async () => {
          if (!verified) await verifyGuestUnmount?.();
          await this.releaseUnusedPacks(new Set([cache.point]));
        }),
      ).catch(() => {
        process.stderr.write(
          "Docker tool cache could not be reclaimed after detachment\n",
        );
      });
    }
    return true;
  }

  /** Reclaims unused loop mounts independently of the verified allocation result. */
  private async releaseUnusedPacks(
    candidates?: ReadonlySet<string>,
  ): Promise<void> {
    const rows = await this.mounts().catch(() => {
      process.stderr.write("Docker tool cache inventory could not be read\n");
      return [];
    });
    for (const cache of this.cacheMounts(rows)) {
      if (
        (!candidates || candidates.has(cache.point)) &&
        rows.filter((row: Mount): boolean => row.device === cache.device)
          .length === 1
      ) {
        try {
          await this.assertLoopMount(cache, undefined, true);
          await this.unmountTarget(cache.point);
          const now = new Date();
          await utimes(
            this.downloadDirectory(basename(cache.point)),
            now,
            now,
          ).catch((error: unknown) => {
            if (!isAbsent(error)) throw error;
          });
        } catch {
          process.stderr.write(
            "An unused Docker tool cache could not be reclaimed\n",
          );
        }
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
