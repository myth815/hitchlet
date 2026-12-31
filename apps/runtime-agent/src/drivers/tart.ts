import { AsyncLocalStorage } from "node:async_hooks";
import {
  EngineStorageRevisionSchema,
  type EngineStorageBacking,
} from "@hitchlet/contracts/admin";
import { requireEngineStorageCapacity } from "../engine-storage.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  lstat,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  open,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { cpus, homedir, totalmem } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import {
  tartAllocationOwnerTuple,
  tartAllocationIdentitySchema,
  canonicalTartNetworkPlan,
  tartGuestBootstrapReceiptSchema,
  tartProjectReceiptSchema,
  tartProjectRequestSchema,
  tartProjectTargetSchema,
  tartGuestBootstrapRequestSchema,
  tartLocalTemplateRefSchema,
  tartReconcileRequestSchema,
  tartProjectBindingSchema,
  tartResourceSpecSchema,
  tartNetworkPlanSchema,
  tartNetworkCleanupReceiptSchema,
  tartRuntimeFactsSchema,
  type TartAllocationIdentity,
  type TartGuestBootstrapReceipt,
  type TartGuestBootstrapRequest,
  type TartInspection,
  type TartLocalTemplateRef,
  type TartReconcileRequest,
  type TartResourceSpec,
  type TartRuntimeFacts,
  type TartRuntimeTemplateProof,
  type TartNetworkPlan,
  type TartNetworkObservation,
  type TartNetworkCleanupReceipt,
} from "@hitchlet/contracts/internal";
import {
  checkUserNetLauncher,
  launchUserNet,
  observeUserNet,
  userNetExited,
} from "./tart-usernet.js";
import { TartProjectFiles } from "./tart-project-disk.js";
import {
  TartCheckoutFiles,
  tartCaptureSelectionSchema,
  tartCheckoutDisksSchema,
  tartStateFile,
  type TartCaptureSelection,
  type TartCheckoutDisks,
  type TartMountedWorkspaceLayer,
  type TartRetainedDisks,
  type TartWorkspaceLayer,
} from "./tart-checkout-disks.js";
import { canonical, hash } from "../canonical.js";
import {
  assertCommandActive,
  currentCommandDeadlineMs,
  runFixedCommand,
} from "../command-exec.js";
import {
  compileTartNetworkPolicy,
  hashSoftnetPolicy,
  sameSoftnetPolicy,
  type TartNetworkAdapter,
  type TartNetworkSession,
} from "./tart-network.js";

const execFileAsync = promisify(execFile);
const SHORT_COMMAND_MS = 15_000;
const IP_DEADLINE_MS = 90_000;
const IP_POLL_MS = 1_000;
const RUN_EXIT_MS = 5_000;
const MAX_OUTPUT = 1024 * 1024;
const GUEST_BOOTSTRAP_TIMEOUT_MS = 120_000;
const MAX_GUEST_BOOTSTRAP_OUTPUT = 256 * 1024;
const TEMPLATE_BUNDLE_FILES = ["config.json", "disk.img", "nvram.bin"] as const;

const checkoutCaptureSchema = z.strictObject({
  identity: tartAllocationIdentitySchema,
  selection: tartCaptureSelectionSchema,
  phase: z.enum(["requested", "quiesced", "stopping", "stopped", "suspended"]),
  native: z.strictObject({ scope: z.string(), shape: z.string() }).optional(),
});

const manifestBase = {
  version: z.literal(2),
  identity: tartAllocationIdentitySchema,
  highestControlVersion: z.number().int().positive(),
  vmName: z.string(),
  engineStorage: EngineStorageRevisionSchema.optional(),
  home: z
    .object({ path: z.string(), device: z.string(), inode: z.string() })
    .strict(),
};
const ownedManifestSchema = z
  .object({
    ...manifestBase,
    phase: z.enum(["clone_intent", "owned", "deleting"]),
    resources: tartResourceSpecSchema,
    project: tartProjectBindingSchema.optional(),
    checkoutDisks: tartCheckoutDisksSchema.optional(),
    checkoutMounted: z.boolean().optional(),
    checkoutWorkspaceVolumes: z.record(z.string(), z.uuid()).optional(),
    checkoutCapture: checkoutCaptureSchema.optional(),
    checkoutResume: z.enum(["prepared", "active"]).optional(),
    templateRef: tartLocalTemplateRefSchema,
    networkPlan: tartNetworkPlanSchema,
    userNat: z.literal(true).optional(),
    userNetSession: z.uuid().optional(),
    networkLaunchIntent: z.boolean().optional(),
    networkProcess: z
      .object({
        pid: z.number().int().positive().safe(),
        startedAt: z.string().datetime({ offset: true }),
        policyHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
    networkCleanupReceipt: tartNetworkCleanupReceiptSchema.optional(),
    templateIdentity: z
      .object({
        device: z.string(),
        inode: z.string(),
        macAddress: z.string().regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i),
      })
      .strict()
      .optional(),
    instance: z
      .object({
        device: z.string(),
        inode: z.string(),
        macAddress: z.string().regex(/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i),
        guestOS: z.enum(["darwin", "linux"]),
        arch: z.literal("arm64"),
      })
      .strict()
      .optional(),
    projectTarget: tartProjectTargetSchema.optional(),
    projectEndpoint: tartProjectReceiptSchema.optional(),
    bootstrapRequest: tartGuestBootstrapRequestSchema.optional(),
    bootstrapReceipt: tartGuestBootstrapReceiptSchema.optional(),
  })
  .strict()
  .refine((vm) =>
    vm.userNat
      ? vm.networkPlan.mode === "trusted_nat" &&
        !!vm.networkLaunchIntent === !!vm.userNetSession
      : vm.userNetSession === undefined,
  );
const releasedTombstoneSchema = z
  .object({
    ...manifestBase,
    phase: z.literal("released"),
    checkoutCapture: checkoutCaptureSchema.optional(),
    networkPlan: tartNetworkPlanSchema.optional(),
    networkLaunchIntent: z.boolean().optional(),
    networkProcess: z
      .object({
        pid: z.number().int().positive().safe(),
        startedAt: z.string().datetime({ offset: true }),
        policyHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
    networkCleanupReceipt: tartNetworkCleanupReceiptSchema.optional(),
  })
  .strict();
const manifestSchema = z.union([ownedManifestSchema, releasedTombstoneSchema]);
const templateFileProofSchema = z
  .object({
    name: z.enum(TEMPLATE_BUNDLE_FILES),
    device: z.string(),
    inode: z.string(),
    size: z.string(),
    mtimeNs: z.string(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const templateRegistrySchema = z
  .object({
    version: z.literal(1),
    templateRef: tartLocalTemplateRefSchema,
    artifactDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    proofKind: z.literal("sealed_local_bundle_v1"),
    sealedAt: z.string().datetime({ offset: true }),
    home: z
      .object({ path: z.string(), device: z.string(), inode: z.string() })
      .strict(),
    files: z
      .array(templateFileProofSchema)
      .length(TEMPLATE_BUNDLE_FILES.length)
      .superRefine((files, context) => {
        if (
          TEMPLATE_BUNDLE_FILES.some(
            (name) => files.filter((file) => file.name === name).length !== 1,
          )
        )
          context.addIssue({
            code: "custom",
            message: "invalid_bundle_file_set",
          });
      }),
  })
  .strict();

type Manifest = z.infer<typeof ownedManifestSchema>;
type ReleasedTombstone = z.infer<typeof releasedTombstoneSchema>;
type StoredManifest = Manifest | ReleasedTombstone;
type TemplateRegistryRecord = z.infer<typeof templateRegistrySchema>;
type HomeBound = Readonly<{
  home: Readonly<{ path: string; device: string; inode: string }>;
}>;
type InventoryRow = {
  Source: string;
  Name: string;
  Running: boolean;
  State: string;
};
type TartInstanceIdentity = {
  device: string;
  inode: string;
  macAddress: string;
  guestOS: "darwin" | "linux";
  arch: "arm64";
};
type TemplateFacts = {
  ref: TartLocalTemplateRef;
  identity: { device: string; inode: string; macAddress: string };
};
type RunningChild = TartNetworkSession & {
  policy: ReturnType<typeof compileTartNetworkPolicy>;
  instance: TartInstanceIdentity;
};
type CheckoutCapture = z.infer<typeof checkoutCaptureSchema>;
const checkoutCanarySchema = z.strictObject({
  key: z.uuid(),
  expected: z.uuid().nullable(),
  write: z.uuid().optional(),
});
type CheckoutCanary = z.infer<typeof checkoutCanarySchema>;
const checkoutGuestProofSchema = z.strictObject({
  challenge: z.uuid(),
  canaryVerified: z.literal(true).optional(),
  slots: z.array(z.strictObject({ slotId: z.string(), volumeId: z.uuid() })),
});
type CheckoutGuestProof = z.infer<typeof checkoutGuestProofSchema>;

/** The network owner fences the old grant and the guest before launching the native process. */
type TartExecutionFence = Readonly<{
  launch(
    input: Readonly<{
      executable: string;
      home: string;
      env: NodeJS.ProcessEnv;
      args: readonly string[];
      vmName: string;
      diskImages: readonly string[];
    }>,
  ): Promise<ChildProcess>;
  /** Binds the fresh management identity and opens the frozen network. */
  publish(
    receipt: Extract<TartGuestBootstrapReceipt, { status: "applied" }>,
  ): Promise<void>;
  contain(): Promise<void>;
  isolatedSession?(): Readonly<{
    session: TartNetworkSession;
    policy: ReturnType<typeof compileTartNetworkPolicy>;
  }>;
}>;
type PreparedExecution = Readonly<{
  image: NonNullable<TartRetainedDisks["state"]>;
  fence: TartExecutionFence;
  bootstrap: TartGuestBootstrapRequest;
}>;

export type TartDriverOptions = Readonly<{
  /** Dedicated Tart home; never point this at a user's regular Tart home. */
  tartHome: string;
  /** Durable, private directory for this driver's ownership manifests. */
  manifestDirectory: string;
  /** Absolute executable path. Production callers fix this to their installed Tart binary. */
  executable: string;
  /** Optional strong-isolation backend. Trusted NAT runs do not require Softnet. */
  networkAdapter?: TartNetworkAdapter;
  /** Local trusted NAT only. Frozen at clone time. */
  trustedNatBackend?: "shared" | "user";
  /** Provided by the network and management boundary after native qualification. */
  fenceExecutionRestore?(
    input: Readonly<{
      previous: TartAllocationIdentity;
      next: TartAllocationIdentity;
      network: TartNetworkPlan;
    }>,
  ): Promise<TartExecutionFence | undefined>;
  templateRegistryDirectory?: string;
  storageRoots?: readonly string[];
}>;

/**
 * Finite, local Tart CLI adapter for macOS arm64. This is not a controller
 * ProvisionPlan implementation and does not qualify guest networking or boot.
 * Every command uses fixed argv with shell:false and a private TART_HOME.
 */
export class TartLocalDriver {
  private readonly catalogHome: string;
  private readonly storageRoots: ReadonlySet<string>;
  private readonly projectFiles = new TartProjectFiles();
  private readonly checkoutFiles = new TartCheckoutFiles();
  private readonly leaseHome = new AsyncLocalStorage<string>();
  private readonly manifestRoot: string;
  private readonly registryRoot: string;
  private readonly executable: string;
  private readonly userNat: boolean;
  private readonly networkAdapter: TartNetworkAdapter | undefined;
  private readonly natChildren = new Map<
    string,
    { child: ChildProcess; exit: Promise<number | null> }
  >();
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly children = new Map<string, RunningChild>();
  private readonly ownedRunningVMs = new Set<string>();
  private readonly operations = new Map<string, Promise<void>>();
  private readonly fenceExecutionRestore: TartDriverOptions["fenceExecutionRestore"];
  private closed = false;

  constructor(options: TartDriverOptions) {
    if (process.platform !== "darwin" || process.arch !== "arm64")
      throw new Error("tart_host_unsupported");
    if (!options.tartHome || !options.manifestDirectory || !options.executable)
      throw new Error("tart_driver_paths_required");
    if (!options.executable.startsWith("/"))
      throw new Error("tart_executable_must_be_absolute");
    this.catalogHome = resolve(options.tartHome);
    this.storageRoots = new Set(
      options.storageRoots?.map((path) => resolve(path)),
    );
    if (
      this.home === resolve(homedir()) ||
      this.home === resolve(homedir(), ".tart") ||
      this.home.startsWith(`${resolve(homedir(), ".tart")}/`) ||
      this.home === "/"
    )
      throw new Error("tart_home_must_be_dedicated");
    this.manifestRoot = resolve(options.manifestDirectory);
    if (
      this.manifestRoot === this.home ||
      this.manifestRoot.startsWith(`${this.home}/`)
    )
      throw new Error("tart_manifest_must_be_outside_home");
    this.registryRoot = resolve(
      options.templateRegistryDirectory ??
        join(this.manifestRoot, "template-registry"),
    );
    if (
      this.registryRoot === this.home ||
      this.registryRoot.startsWith(`${this.home}/`)
    )
      throw new Error("tart_template_registry_must_be_outside_home");
    this.executable = options.executable;
    this.userNat = options.trustedNatBackend === "user";
    this.networkAdapter = options.networkAdapter;
    this.fenceExecutionRestore = options.fenceExecutionRestore;
    this.baseEnv = {
      ...process.env,
      TART_NO_AUTO_PRUNE: "1",
      LC_ALL: "C",
      LANG: "C",
    };
  }

  private get home(): string {
    return this.leaseHome.getStore() ?? this.catalogHome;
  }

  private get vmRoot(): string {
    return join(this.home, "vms");
  }

  private get env(): NodeJS.ProcessEnv {
    return { ...this.baseEnv, TART_HOME: this.home };
  }

  private catalog<T>(work: () => Promise<T>): Promise<T> {
    return this.leaseHome.run(this.catalogHome, work);
  }

  private async storageAt(
    path: string,
  ): Promise<EngineStorageBacking | undefined> {
    const selected = resolve(path);
    if (
      !this.storageRoots.has(selected) ||
      [this.catalogHome, this.manifestRoot, this.registryRoot].some(
        (other) =>
          other === selected ||
          other.startsWith(selected + "/") ||
          selected.startsWith(other + "/"),
      ) ||
      selected === "/" ||
      selected === homedir() ||
      selected === resolve(homedir(), ".tart") ||
      selected.startsWith(resolve(homedir(), ".tart") + "/")
    )
      return undefined;
    try {
      const [root, source, filesystem] = await Promise.all([
        lstat(selected, { bigint: true }),
        lstat(join(this.catalogHome, "vms"), { bigint: true }),
        execFileAsync("/bin/df", ["-P", "-t", "apfs", selected], {
          timeout: 3_000,
        }),
      ]);
      if (
        !root.isDirectory() ||
        !source.isDirectory() ||
        source.dev !== root.dev ||
        root.uid !== BigInt(process.getuid!()) ||
        (root.mode & 0o077n) !== 0n ||
        !filesystem.stdout.trim() ||
        (await realpath(selected)) !== selected
      )
        return undefined;
      const vms = await lstat(join(selected, "vms"), { bigint: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (
        vms &&
        (!vms.isDirectory() ||
          vms.dev !== source.dev ||
          (vms.mode & 0o022n) !== 0n)
      )
        return undefined;
      return {
        path: selected,
        kind: "local",
        backingId: hash({
          path: selected,
          device: String(root.dev),
          inode: String(root.ino),
        }).slice("sha256:".length),
      };
    } catch {
      return undefined;
    }
  }

  private inAllocation(
    identity: TartAllocationIdentity,
    work: () => Promise<TartInspection>,
    requested?: TartReconcileRequest["engineStorage"],
  ): Promise<TartInspection> {
    return this.exclusive(ownerKey(identity), async () => {
      const saved = await this.readManifest(this.manifestPath(identity));
      if (saved?.engineStorage) {
        const { home, engineStorage } = saved;
        if (
          !sameOwner(saved.identity, identity) ||
          home.path !== engineStorage.path
        )
          return unknown(identity, "storage_manifest_owner_mismatch");
        if (
          requested &&
          (requested.revisionId !== engineStorage.revisionId ||
            requested.backingId !== engineStorage.backingId ||
            requested.kind !== engineStorage.kind ||
            requested.path !== engineStorage.path)
        )
          return unknown(identity, "engine_storage_binding_changed");
        return this.leaseHome.run(home.path, async () =>
          (await this.matchesHome(saved))
            ? work()
            : unknown(identity, "tart_home_identity_changed"),
        );
      }
      if (!saved && requested?.backingId) {
        const found = await this.storageAt(requested.path);
        if (
          !found ||
          found.backingId !== requested.backingId ||
          found.kind !== requested.kind
        )
          return unknown(identity, "engine_storage_backing_changed");
        return this.leaseHome.run(found.path, work);
      }
      if (saved && saved.phase !== "released" && requested?.backingId)
        return unknown(identity, "engine_storage_binding_changed");
      return work();
    });
  }

  /** Resolves only enrolled, still physically valid APFS Engine backing. */
  async archiveStageBacking(pathDigest: string): Promise<string | undefined> {
    const paths = [...this.storageRoots].filter(
      (path) =>
        "sha256:" + createHash("sha256").update(path).digest("hex") ===
        pathDigest,
    );
    if (paths.length !== 1) return undefined;
    return (await this.storageAt(paths[0]!))?.path;
  }

  /** A cold stage is not a running VM, and absence must be observed on its
   * selected native backing, not merely in the catalog home. */
  async inspectArchiveStageTarget(
    rawIdentity: unknown,
    backing: string,
  ): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    return this.exclusive(ownerKey(identity), async () => {
      if (!(await this.storageAt(backing)))
        return unknown(identity, "engine_storage_backing_changed");
      const saved = await this.readManifest(this.manifestPath(identity));
      if (saved && saved.home.path !== backing)
        return unknown(identity, "engine_storage_binding_changed");
      return this.leaseHome.run(backing, () => this.inspectOwned(identity));
    });
  }

  inspect(rawIdentity: unknown): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    return this.inAllocation(identity, () => this.inspectOwned(identity));
  }

  // Tart stop can escalate. Only advertise it for explicit force operations.
  power(
    input: unknown,
    target: string,
    action: "wake" | "forceShutdown" | "forceRestart",
  ): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(input);
    return this.inAllocation(identity, async () => {
      const path = this.manifestPath(identity);
      const owned = async () => {
        const manifest = await this.readManifest(path);
        if (
          !manifest ||
          manifest.phase !== "owned" ||
          manifest.checkoutCapture ||
          manifest.checkoutResume ||
          !manifest.instance ||
          manifest.vmName !== target ||
          !sameOwner(manifest.identity, identity) ||
          manifest.identity.operationId !== identity.operationId ||
          manifest.identity.controlVersion !== identity.controlVersion ||
          !acceptsFence(manifest, identity) ||
          !(await this.matchesHome(manifest)) ||
          (await this.verifyOwned(manifest)) !== "present"
        )
          throw new Error("tart_power_target_changed");
        return manifest;
      };
      const initial = await owned();
      let current = await this.inspectOwned(identity);
      if (current.presence !== "present" || current.vmName !== target)
        return unknown(identity, "target_absent");
      if (action !== "wake") {
        if (current.state !== "running")
          return unknown(identity, "vm_not_running");
        await this.runShort(["stop", "--timeout", "1", target]);
        if (!(await this.stopRunChild(target, initial)))
          return unknown(identity, "native_stop_unverified");
        current = await this.inspectOwned(identity);
        if (action === "forceShutdown") return current;
      }
      if (current.presence !== "present" || current.state !== "stopped")
        return unknown(identity, "vm_not_stopped");
      const manifest = await owned();
      const plan = manifest.networkPlan;
      if (!manifest.instance || !plan || manifest.networkCleanupReceipt)
        return unknown(identity, "network_unavailable");
      if (plan.mode === "trusted_nat")
        await this.startNatRun(target, path, manifest);
      else {
        if (!this.networkAdapter)
          return unknown(identity, "tart_network_adapter_unavailable");
        const policy = compileTartNetworkPolicy(plan);
        await this.startRun(
          target,
          identity,
          plan,
          policy,
          path,
          manifest,
          manifest.instance,
        );
      }
      for (let attempt = 0; attempt < 30; attempt++) {
        if (manifest.checkoutDisks)
          await this.confirmCheckoutMounts(path, manifest);
        const result = await this.inspectOwned(identity);
        if (result.presence === "present" && result.state === "running")
          return result;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return unknown(identity, "start_not_observed");
    });
  }

  reconcile(
    rawRequest: unknown,
    rawCheckoutDisks?: unknown,
  ): Promise<TartInspection> {
    const request = tartReconcileRequestSchema.parse(rawRequest);
    const parsed =
      rawCheckoutDisks === undefined
        ? undefined
        : tartCheckoutDisksSchema.parse(rawCheckoutDisks);
    const checkout = parsed && {
      ...parsed,
      workspaces: [...parsed.workspaces].sort((a, b) =>
        a.slotId < b.slotId ? -1 : 1,
      ),
    };
    return this.inAllocation(
      request.identity,
      () => this.reconcileOwned(request, checkout),
      request.engineStorage,
    );
  }

  /** Called by the Storage operation before the old VM and its write layers can be removed. */
  captureCheckout(
    rawIdentity: unknown,
    rawSelection: unknown,
    rawFrozenIdentity: unknown = rawIdentity,
  ): Promise<TartRetainedDisks> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    const frozenIdentity =
      tartAllocationIdentitySchema.parse(rawFrozenIdentity);
    const parsed = tartCaptureSelectionSchema.parse(rawSelection);
    const selection = {
      ...parsed,
      workspaceSlotIds: [...parsed.workspaceSlotIds].sort(),
    };
    return this.exclusive(ownerKey(identity), async () => {
      const path = this.manifestPath(identity);
      const manifest = await this.readManifest(path);
      if (
        !manifest ||
        !sameOwner(manifest.identity, identity) ||
        !sameOwner(frozenIdentity, identity) ||
        frozenIdentity.controlVersion > identity.controlVersion ||
        (frozenIdentity.controlVersion === identity.controlVersion &&
          !sameActionIdentity(frozenIdentity, identity)) ||
        !acceptsFence(manifest, identity)
      )
        throw new Error("tart_checkout_capture_owner_unknown");
      if (
        frozenIdentity.controlVersion < identity.controlVersion &&
        (!manifest.checkoutCapture ||
          !sameActionIdentity(
            manifest.checkoutCapture.identity,
            frozenIdentity,
          ))
      )
        throw new Error("tart_checkout_original_save_unverified");
      if (
        manifest.home.path !== this.catalogHome &&
        (manifest.home.path !== manifest.engineStorage?.path ||
          !this.storageRoots.has(manifest.home.path))
      )
        throw new Error("tart_checkout_capture_home_unknown");
      return this.leaseHome.run(manifest.home.path, () =>
        this.captureCheckoutOwned(
          path,
          identity,
          manifest,
          selection,
          frozenIdentity,
        ),
      );
    });
  }

  /** Native read/write evidence for a dedicated checkout qualification VM. */
  probeCheckout(
    rawIdentity: unknown,
    rawCanary: unknown,
  ): Promise<CheckoutGuestProof> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    const canary = checkoutCanarySchema.parse(rawCanary);
    if (identity.purpose !== "validation")
      throw new Error("tart_checkout_probe_requires_validation_owner");
    return this.exclusive(ownerKey(identity), async () => {
      const manifest = await this.readManifest(this.manifestPath(identity));
      if (
        manifest?.phase !== "owned" ||
        !sameActionIdentity(manifest.identity, identity) ||
        !manifest.checkoutDisks ||
        manifest.checkoutCapture ||
        (manifest.checkoutDisks.workspaces.length > 0 &&
          !manifest.checkoutMounted) ||
        (manifest.home.path !== this.catalogHome &&
          (manifest.engineStorage?.path !== manifest.home.path ||
            !this.storageRoots.has(manifest.home.path)))
      )
        throw new Error("tart_checkout_probe_owner_unverified");
      return this.leaseHome.run(manifest.home.path, async () => {
        if (
          !(await this.matchesHome(manifest)) ||
          (await this.checkoutNativeState(manifest)) !== "running"
        )
          throw new Error("tart_checkout_probe_owner_unverified");
        return this.checkoutGuest(
          manifest,
          "probe",
          await this.checkoutLayers(manifest, false),
          false,
          canary,
        );
      });
    });
  }

  destroy(
    rawIdentity: unknown,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    return this.inAllocation(identity, () =>
      this.destroyOwned(identity, projectDisposition),
    );
  }

  revokeNetwork(
    rawIdentity: unknown,
    rawNetwork: unknown,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    const network = tartNetworkPlanSchema.parse(rawNetwork);
    return this.inAllocation(identity, () =>
      this.revokeNetworkOwned(identity, network, projectDisposition),
    );
  }

  projectNetwork(
    rawIdentity: unknown,
    rawRequest: unknown,
  ): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    const { setupKey, ...target } = tartProjectRequestSchema.parse(rawRequest);
    return this.inAllocation(identity, async () => {
      const path = this.manifestPath(identity);
      let manifest = await this.readManifest(path);
      if (
        !manifest ||
        manifest.phase !== "owned" ||
        manifest.checkoutCapture ||
        !manifest.instance ||
        manifest.instance.guestOS !== manifest.templateRef.guestOS ||
        identity.purpose !== "tenant" ||
        manifest.networkPlan.mode !== "trusted_nat" ||
        manifest.networkCleanupReceipt ||
        !sameActionIdentity(manifest.identity, identity) ||
        manifest.highestControlVersion !== identity.controlVersion ||
        !(await this.matchesHome(manifest))
      )
        return unknown(identity, "guest_project_identity_mismatch");
      if (
        manifest.projectTarget
          ? setupKey !== undefined ||
            canonical(manifest.projectTarget) !== canonical(target)
          : !setupKey || manifest.bootstrapRequest
      )
        return unknown(identity, "guest_project_target_changed");
      const vm = await this.inspectOwned(identity);
      if (
        vm.presence !== "present" ||
        vm.state !== "running" ||
        vm.vmName !== manifest.vmName
      )
        return unknown(identity, "guest_project_vm_unavailable");
      // Never persist enrollment material. A lost response is recovered using
      // only the original guest state and public target on the same VM.
      if (!manifest.projectTarget) {
        manifest = { ...manifest, projectTarget: target };
        await this.writeManifest(path, manifest);
      }
      const program = await readFile(
        new URL("./tart-guest-project.cjs", import.meta.url),
        "utf8",
      );
      const owner = createHash("sha256")
        .update(ownerKey(identity))
        .digest("hex");
      const result = await this.runInteractive(
        [
          "exec",
          "-i",
          manifest.vmName,
          "/usr/bin/sudo",
          "-n",
          manifest.templateRef.guestOS === "darwin"
            ? "/opt/homebrew/bin/node"
            : "/usr/local/bin/node",
          "-e",
          program,
        ],
        JSON.stringify({ ...target, owner, ...(setupKey && { setupKey }) }) +
          "\n",
      );
      const projectEndpoint = tartProjectReceiptSchema.parse({
        ...target,
        proof: JSON.parse(result.stdout),
      });
      if (
        manifest.projectEndpoint &&
        canonical(manifest.projectEndpoint) !== canonical(projectEndpoint)
      )
        return unknown(identity, "guest_project_peer_changed");
      if ((await this.verifyOwned(manifest)) !== "present")
        return unknown(identity, "guest_project_owner_changed");
      if (!manifest.projectEndpoint)
        await this.writeManifest(path, { ...manifest, projectEndpoint });
      return this.inspectOwned(identity);
    });
  }

  bootstrapApply(
    rawIdentity: unknown,
    rawRequest: unknown,
  ): Promise<TartInspection> {
    const identity = tartAllocationIdentitySchema.parse(rawIdentity);
    const request = tartGuestBootstrapRequestSchema.parse(rawRequest);
    return this.inAllocation(identity, () =>
      this.bootstrapApplyOwned(identity, request),
    );
  }

  async facts(
    nativeRuntimeNamespaceId: string,
    storagePath?: string,
  ): Promise<TartRuntimeFacts> {
    await this.prepareDirectories();
    const namespaceId = z.string().uuid().parse(nativeRuntimeNamespaceId);
    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      throw new Error("tart_inventory_incomplete");
    const templates: TartRuntimeTemplateProof[] = [];
    const registryEntries = await readdir(this.registryRoot, {
      withFileTypes: true,
    });
    for (const entry of registryEntries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const record = await this.readTemplateRegistryByPath(
        join(this.registryRoot, entry.name),
      );
      if (!record) continue;
      const expected = record.templateRef;
      if (
        entry.name !==
        `${createHash("sha256").update(expected.name).digest("hex")}.json`
      )
        continue;
      const row = inventory.rows.find((item) => item.Name === expected.name);
      if (
        !row ||
        row.Source !== "local" ||
        row.Running ||
        row.State !== "stopped"
      )
        continue;
      const actual = await this.readTemplateFacts(expected.name);
      if (!actual || !sameTemplateRef(actual.ref, expected)) continue;
      if (
        record.artifactDigest !==
          templateArtifactDigest(record.templateRef, record.files) ||
        !(await this.matchesHome(record)) ||
        !(await this.templateFilesUnchanged(record))
      )
        continue;
      templates.push(templateProof(record));
    }
    const versionResult = await this.runShort(["--version"]);
    const tartVersion = (versionResult.stdout || versionResult.stderr).trim();
    const location = storagePath
      ? await this.storageAt(storagePath)
      : undefined;
    return tartRuntimeFactsSchema.parse({
      nativeRuntimeNamespaceId: namespaceId,
      tartVersion,
      hostOS: "macos",
      hostArch: "arm64",
      hostCpuCount: cpus().length,
      hostMemoryBytes: totalmem(),
      storageRoot: this.vmRoot,
      ...(location ? { storageLocation: location } : {}),
      templates,
    });
  }

  sealTemplate(rawName: unknown): Promise<TartRuntimeTemplateProof> {
    const name = z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
      .parse(rawName);
    return this.exclusive(`template:${name}`, () =>
      this.sealTemplateOwned(name),
    );
  }

  private async sealTemplateOwned(
    name: string,
  ): Promise<TartRuntimeTemplateProof> {
    await this.prepareDirectories();
    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      throw new Error("tart_inventory_incomplete");
    const row = inventory.rows.find((item) => item.Name === name);
    if (
      !row ||
      row.Source !== "local" ||
      row.Running ||
      row.State !== "stopped"
    )
      throw new Error("tart_template_not_stopped");
    const initial = await this.readTemplateFacts(name);
    if (!initial) throw new Error("tart_template_configuration_unavailable");
    const files: z.infer<typeof templateFileProofSchema>[] = [];
    for (const fileName of TEMPLATE_BUNDLE_FILES)
      files.push(
        await hashTemplateFile(join(this.vmRoot, name, fileName), fileName),
      );
    const final = await this.readTemplateFacts(name);
    if (
      !final ||
      !sameTemplateRef(initial.ref, final.ref) ||
      !sameTemplateFacts(initial.ref, initial.identity, final)
    )
      throw new Error("tart_template_changed_while_sealing");
    const record: TemplateRegistryRecord = templateRegistrySchema.parse({
      version: 1,
      templateRef: initial.ref,
      artifactDigest: templateArtifactDigest(initial.ref, files),
      proofKind: "sealed_local_bundle_v1",
      sealedAt: new Date().toISOString(),
      home: await this.homeIdentity(),
      files,
    });
    await this.writeTemplateRegistry(name, record);
    return templateProof(record);
  }

  /** Stop accepting work and wait for in-flight CLI state transitions. Running
   * VMs are left intact; close never treats a run-child exit as VM absence. */
  async close(): Promise<
    Readonly<{ lastObservedOwnedRunningVMs: readonly string[] }>
  > {
    this.closed = true;
    await Promise.all([...this.operations.values()]);
    return { lastObservedOwnedRunningVMs: [...this.ownedRunningVMs] };
  }

  private async exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("tart_driver_closed");
    const previous = this.operations.get(key) ?? Promise.resolve();
    let finish!: () => void;
    const current = new Promise<void>((resolvePromise) => {
      finish = resolvePromise;
    });
    const tail = previous.then(() => current);
    this.operations.set(key, tail);
    await previous;
    try {
      if (this.closed) throw new Error("tart_driver_closed");
      return await work();
    } finally {
      finish();
      if (this.operations.get(key) === tail) this.operations.delete(key);
    }
  }

  private async reconcileOwned(
    request: TartReconcileRequest,
    checkout?: TartCheckoutDisks,
  ): Promise<TartInspection> {
    const { identity } = request;
    const trustedNat = request.network.mode === "trusted_nat";
    if (checkout && request.project)
      return unknown(identity, "tart_checkout_conflicts_with_project_disk");
    if (trustedNat) {
      const { contractHash, ...unhashed } = request.network;
      const expected =
        "sha256:" +
        createHash("sha256")
          .update(canonicalTartNetworkPlan(unhashed))
          .digest("hex");
      if (contractHash !== expected)
        return unknown(identity, "tart_network_contract_hash_mismatch");
    }
    if (!trustedNat && !this.networkAdapter)
      return unknown(identity, "tart_network_adapter_unavailable");
    let compiledPolicy: ReturnType<typeof compileTartNetworkPolicy>;
    try {
      compiledPolicy = trustedNat
        ? { allow: [], block: [], policyHash: request.network.contractHash }
        : compileTartNetworkPolicy(request.network);
    } catch (error) {
      return unknown(
        identity,
        error instanceof Error ? error.message : "tart_network_plan_invalid",
      );
    }
    await this.prepareDirectories();
    const vmName = this.vmName(identity);
    const manifestPath = this.manifestPath(identity);
    let manifest = await this.readManifest(manifestPath);
    const freshIntent = manifest === undefined;
    let execution: PreparedExecution | undefined;
    if (freshIntent && request.engineStorage) {
      if (
        resolve(request.engineStorage.path) !==
        (request.engineStorage.backingId ? this.home : this.vmRoot)
      )
        return unknown(identity, "engine_storage_root_changed");
    }
    if (freshIntent) {
      const blankMiB =
        checkout?.workspaces.reduce(
          (total, slot) =>
            total +
            ("blankBytes" in slot
              ? Math.ceil(slot.blankBytes / (1024 * 1024))
              : 0),
          0,
        ) ?? 0;
      const requiredMiB = Math.max(
        blankMiB,
        request.engineStorage?.requiredMiB ?? 0,
      );
      if (requiredMiB > 0)
        await requireEngineStorageCapacity(this.vmRoot, requiredMiB);
    }

    if (request.project && request.template.guestOS !== "darwin")
      return unknown(identity, "tart_project_requires_macos_guest");
    if (manifest?.checkoutCapture)
      return unknown(identity, "tart_checkout_vm_fenced_for_capture");
    if (
      manifest &&
      manifest.phase !== "released" &&
      canonical(manifest.checkoutDisks ?? null) !== canonical(checkout ?? null)
    )
      return unknown(identity, "tart_checkout_disk_selection_changed");
    if (
      manifest &&
      manifest.phase !== "released" &&
      canonical(manifest.project ?? null) !== canonical(request.project ?? null)
    )
      return unknown(identity, "tart_project_contract_changed");
    if (manifest && !sameOwner(manifest.identity, identity))
      return unknown(identity, "manifest_owner_mismatch");
    if (
      manifest?.phase !== "released" &&
      manifest &&
      (!manifest.networkPlan ||
        canonicalTartNetworkPlan(manifest.networkPlan) !==
          canonicalTartNetworkPlan(request.network))
    )
      return unknown(identity, "network_contract_changed");
    if (manifest && !(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    if (manifest?.phase === "released") return this.inspectOwned(identity);
    if (manifest?.phase === "deleting")
      return unknown(identity, "deletion_in_progress");
    if (manifest && !acceptsFence(manifest, identity))
      return unknown(identity, "stale_control_fence");
    if (manifest?.checkoutResume === "prepared")
      return unknown(identity, "tart_execution_resume_outcome_unknown");

    if (!manifest) {
      const inventory = await this.inventory();
      if (inventory.status !== "complete")
        return unknown(identity, "inventory_incomplete");
      if (inventory.names.has(vmName))
        return unknown(identity, "unmanifested_vm_name_collision");
      if (checkout) {
        const parents = [
          ...Object.values(checkout.system ?? {}),
          ...checkout.workspaces.flatMap((slot) =>
            "image" in slot ? [slot.image] : [],
          ),
        ];
        const roots = this.checkoutParentRoots();
        await Promise.all(
          parents.map((image) => this.checkoutFiles.verify(image, roots)),
        );
      }
      const templates =
        this.home === this.catalogHome
          ? inventory
          : await this.catalog(() => this.inventory());
      if (templates.status !== "complete")
        return unknown(identity, "template_inventory_incomplete");
      if (!checkout?.system && !templates.names.has(request.template.name))
        return unknown(identity, "local_template_not_found");
      const templateRow = templates.rows.find(
        (item) => item.Name === request.template.name,
      );
      if (
        !checkout?.system &&
        (!templateRow ||
          templateRow.Source !== "local" ||
          templateRow.Running ||
          templateRow.State !== "stopped")
      )
        return unknown(identity, "template_not_stopped");
      const template = await this.catalog(() =>
        this.readTemplateFacts(request.template.name),
      );
      if (
        !checkout?.system &&
        (!template || !sameTemplateRef(template.ref, request.template))
      )
        return unknown(identity, "local_template_proof_mismatch");
      if (checkout && !checkout.system) {
        const sealed = await this.catalog(async () => {
          const record = await this.readTemplateRegistry(request.template.name);
          return (
            record &&
            sameTemplateRef(record.templateRef, request.template) &&
            (await this.matchesHome(record)) &&
            (await this.templateFilesUnchanged(record))
          );
        });
        if (!sealed)
          return unknown(identity, "tart_checkout_template_seal_unverified");
      }
      if (checkout?.execution && checkout.execution.mode !== "off") {
        const start = await this.prepareExecutionRestore(request, checkout);
        if (typeof start === "string") {
          if (checkout.execution.mode === "require")
            return unknown(identity, start);
        } else execution = start;
      }
      manifest = {
        version: 2,
        identity,
        highestControlVersion: identity.controlVersion,
        vmName,
        phase: "clone_intent",
        resources: request.resources,
        networkPlan: request.network,
        ...(trustedNat && this.userNat && !execution && { userNat: true }),
        ...(request.project ? { project: request.project } : {}),
        ...(checkout ? { checkoutDisks: checkout } : {}),
        ...(execution && { checkoutResume: "prepared" }),
        home: await this.homeIdentity(),
        templateRef: request.template,
        ...(!checkout?.system &&
          template && { templateIdentity: template.identity }),
        ...(request.engineStorage?.backingId
          ? {
              engineStorage: {
                kind: request.engineStorage.kind,
                path: request.engineStorage.path,
                revisionId: request.engineStorage.revisionId,
                backingId: request.engineStorage.backingId,
              },
            }
          : {}),
      };
      await this.writeManifest(manifestPath, manifest);
    }

    if (
      manifest.phase === "clone_intent" &&
      manifest.engineStorage &&
      manifest.instance
    ) {
      const placed = await this.finishCloneHandoff(manifestPath, manifest);
      if (!placed) return unknown(identity, "clone_handoff_not_verified");
      manifest = placed;
    }

    if (manifest.phase === "clone_intent" && checkout?.system) {
      if (!freshIntent)
        return unknown(identity, "interrupted_clone_identity_not_recorded");
      const directory = join(this.vmRoot, vmName);
      await this.checkoutFiles.materializeSystem(
        directory,
        join(this.home, ".hitchlet-checkout-staging"),
        checkout.system,
        this.checkoutParentRoots(),
        execution?.image,
      );
      const previous = await this.readInstanceIdentity(vmName);
      if (!previous || previous.guestOS !== request.template.guestOS)
        return unknown(identity, "tart_checkout_system_config_unverified");
      let instance = previous;
      if (!execution) {
        await this.runShort([
          "set",
          vmName,
          "--random-mac",
          ...(previous.guestOS === "darwin" ? ["--random-serial"] : []),
        ]);
        const configured = await this.readInstanceIdentity(vmName);
        if (
          !configured ||
          configured.macAddress === previous.macAddress ||
          configured.device !== previous.device ||
          configured.inode !== previous.inode
        )
          return unknown(identity, "tart_checkout_cold_identity_unverified");
        instance = configured;
      }
      manifest = { ...manifest, phase: "owned", instance };
      await this.writeManifest(manifestPath, manifest);
    } else if (manifest.phase === "clone_intent") {
      if (!freshIntent)
        return unknown(identity, "interrupted_clone_identity_not_recorded");
      const inventory = await this.catalog(() => this.inventory());
      if (inventory.status !== "complete")
        return unknown(identity, "inventory_incomplete");
      if (inventory.names.has(vmName))
        return unknown(identity, "clone_identity_not_recorded");
      const templateRow = inventory.rows.find(
        (item) => item.Name === request.template.name,
      );
      if (
        !templateRow ||
        templateRow.Source !== "local" ||
        templateRow.Running ||
        templateRow.State !== "stopped"
      )
        return unknown(identity, "template_not_stopped");
      const template = await this.catalog(() =>
        this.readTemplateFacts(request.template.name),
      );
      if (
        !template ||
        !sameTemplateRef(manifest.templateRef, request.template) ||
        !sameTemplateFacts(
          manifest.templateRef,
          manifest.templateIdentity,
          template,
        )
      )
        return unknown(identity, "template_identity_changed");

      await this.catalog(() =>
        this.runShort(
          ["clone", request.template.name, vmName],
          Number.POSITIVE_INFINITY,
        ),
      );
      // Persist immutable instance facts before any mutable configuration command.
      const instance = await this.catalog(() =>
        this.readInstanceIdentity(vmName),
      );
      if (!instance) return unknown(identity, "cloned_vm_identity_unavailable");
      const templateIdentity = manifest.templateIdentity;
      if (!templateIdentity)
        return unknown(identity, "template_identity_missing");
      if (manifest.engineStorage) {
        manifest = { ...manifest, instance };
        await this.writeManifest(manifestPath, manifest);
        const placed = await this.finishCloneHandoff(manifestPath, manifest);
        if (!placed) return unknown(identity, "clone_handoff_not_verified");
        manifest = placed;
      } else {
        manifest = { ...manifest, phase: "owned", instance };
        await this.writeManifest(manifestPath, manifest);
      }
      if (instance.macAddress === templateIdentity.macAddress)
        return unknown(identity, "clone_mac_not_regenerated");
    }

    const ownedInstance = manifest.instance;
    if (!ownedInstance)
      return unknown(identity, "manifest_instance_identity_missing");
    const currentTemplate = await this.catalog(() =>
      this.readTemplateFacts(request.template.name),
    );
    if (
      !checkout?.system &&
      (!currentTemplate ||
        !sameTemplateRef(manifest.templateRef, request.template) ||
        !sameTemplateFacts(
          manifest.templateRef,
          manifest.templateIdentity,
          currentTemplate,
        ))
    )
      return unknown(identity, "template_identity_changed");
    if ((await this.verifyOwned(manifest)) !== "present")
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    if (
      !checkout?.system &&
      (!manifest.templateIdentity ||
        ownedInstance.macAddress === manifest.templateIdentity.macAddress)
    )
      return unknown(identity, "clone_mac_not_regenerated");

    if (manifest.identity.controlVersion < identity.controlVersion) {
      manifest = {
        ...manifest,
        identity,
        highestControlVersion: identity.controlVersion,
        resources: request.resources,
        networkPlan: request.network,
      };
      await this.writeManifest(manifestPath, manifest);
    } else {
      if (!sameActionIdentity(manifest.identity, identity))
        return unknown(identity, "operation_fence_mismatch");
      if (!sameResources(manifest.resources, request.resources))
        return unknown(identity, "operation_resource_mismatch");
    }

    if (request.bootstrap) {
      if (
        request.bootstrap.projectVolumeId !==
        manifest.project?.disk.base.volumeId
      )
        return unknown(identity, "tart_project_bootstrap_volume_changed");
      if (!sameActionIdentity(request.bootstrap.identity, identity))
        return unknown(identity, "bootstrap_action_identity_mismatch");
      if (!validBootstrapPublicKeyFingerprints(request.bootstrap))
        return unknown(identity, "bootstrap_public_key_fingerprint_mismatch");
      if (
        manifest.bootstrapRequest &&
        JSON.stringify(manifest.bootstrapRequest) !==
          JSON.stringify(request.bootstrap)
      )
        return unknown(identity, "bootstrap_request_changed");
      if (!manifest.bootstrapRequest) {
        manifest = { ...manifest, bootstrapRequest: request.bootstrap };
        await this.writeManifest(manifestPath, manifest);
      }
    }

    let observed = await this.readVmConfiguration(vmName);
    if (!observed)
      return unknown(identity, "owned_vm_configuration_unavailable");
    if (!sameResources(observed.resources, request.resources)) {
      if (execution)
        return unknown(identity, "tart_execution_resources_changed");
      await this.runShort([
        "set",
        vmName,
        "--cpu",
        String(request.resources.cpus),
        "--memory",
        String(request.resources.memoryMiB),
      ]);
      observed = await this.readVmConfiguration(vmName);
      const afterSet = await this.readInstanceIdentity(vmName);
      if (
        !observed ||
        !afterSet ||
        !sameInstanceIdentity(ownedInstance, afterSet) ||
        !sameResources(observed.resources, request.resources)
      )
        return unknown(identity, "vm_resource_configuration_unverified");
    }

    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete");
    const row = inventory.rows.find((item) => item.Name === vmName);
    if (!row || row.Source !== "local")
      return unknown(identity, "owned_vm_missing_from_cli_inventory");
    if (execution)
      return this.resumeCheckoutExecution(manifestPath, manifest, execution);
    if (row.State === "suspended")
      return unknown(identity, "tart_execution_restore_must_be_explicit");
    if (trustedNat) {
      if (!row.Running) {
        if (manifest.checkoutResume === "active")
          return unknown(identity, "tart_execution_resume_not_running");
        if (manifest.networkLaunchIntent)
          return unknown(identity, "nat_launch_outcome_unknown");
        await this.startNatRun(vmName, manifestPath, manifest);
      }
    } else if (row.Running) {
      const running = this.children.get(vmName);
      if (!running || running.policy.policyHash !== compiledPolicy.policyHash)
        return unknown(identity, "network_process_untracked");
    } else {
      if (manifest.networkLaunchIntent && !this.children.has(vmName))
        return unknown(identity, "network_launch_outcome_unknown");
      try {
        await this.startRun(
          vmName,
          identity,
          request.network,
          compiledPolicy,
          manifestPath,
          manifest,
          ownedInstance,
        );
      } catch (error) {
        return unknown(
          identity,
          error instanceof Error ? error.message : "tart_network_start_unknown",
        );
      }
    }
    const ipAddress = await this.discoverIp(vmName, manifest);
    if (ipAddress) this.ownedRunningVMs.add(vmName);
    if (checkout?.workspaces.length)
      await this.confirmCheckoutMounts(manifestPath, manifest);
    return this.inspectOwned(identity);
  }

  private checkoutParentRoots(): readonly string[] {
    return [this.catalogHome, ...this.storageRoots];
  }

  private async prepareExecutionRestore(
    request: TartReconcileRequest,
    checkout: TartCheckoutDisks,
  ): Promise<string | PreparedExecution> {
    const previous = checkout.execution?.capturedBy;
    const bootstrap = request.bootstrap;
    if (
      (!this.fenceExecutionRestore &&
        (!this.networkAdapter ||
          request.network.mode !== "isolated_vm" ||
          request.network.tartProject)) ||
      !bootstrap ||
      bootstrap.projectVolumeId ||
      !validBootstrapPublicKeyFingerprints(bootstrap) ||
      bootstrap.networkEvidence.revisionId !== request.network.revisionId ||
      Date.parse(bootstrap.networkEvidence.expiresAt) <= Date.now()
    )
      return "tart_execution_network_or_management_fence_unavailable";
    const { identity } = request;
    if (
      !previous ||
      !checkout.system ||
      previous.allocationId === identity.allocationId ||
      previous.installationId !== identity.installationId ||
      previous.runtimeIdentityId !== identity.runtimeIdentityId
    )
      return "tart_execution_capture_identity_mismatch";
    const captured = await this.readManifest(this.manifestPath(previous));
    const operation = captured?.checkoutCapture;
    if (
      captured?.phase !== "released" ||
      !sameOwner(captured.identity, previous) ||
      !operation?.native ||
      operation.phase !== "suspended" ||
      !sameActionIdentity(operation.identity, previous) ||
      !(await this.matchesHome(captured))
    )
      return "tart_execution_source_not_released";
    if (
      operation.native.shape !==
        executionShape(request.network, request.resources) ||
      operation.native.scope !==
        (await this.executionScope().catch(() => undefined))
    )
      return "tart_execution_host_or_device_shape_mismatch";
    const saved = await this.readCapturedDisks(captured).catch(() => undefined);
    if (
      !saved?.state ||
      canonical(saved.system) !== canonical(checkout.system) ||
      canonical(saved.workspaces) !== canonical(checkout.workspaces)
    )
      return "tart_execution_disk_closure_mismatch";
    const fence = this.fenceExecutionRestore
      ? await this.fenceExecutionRestore({
          previous,
          next: identity,
          network: request.network,
        })
      : this.networkAdapter &&
        isolatedExecutionFence(this.networkAdapter, request.network);
    if (!fence) return "tart_execution_network_or_management_fence_unavailable";
    // The old VM is absent. A one-time native claim prevents concurrent leases
    // from copying and booting a second VM with its preserved hardware identity.
    const directory = dirname(saved.state.path);
    try {
      await writeFile(
        join(directory, ".execution-claimed"),
        canonical(identity),
        {
          flag: "wx",
          mode: 0o600,
          flush: true,
        },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        await fence.contain();
        return "tart_execution_already_claimed";
      }
      throw error;
    }
    const captureDirectory = await open(directory, "r");
    try {
      await captureDirectory.sync();
    } finally {
      await captureDirectory.close();
    }
    return { image: saved.state, fence, bootstrap };
  }

  private async resumeCheckoutExecution(
    path: string,
    manifest: Manifest,
    execution: PreparedExecution,
  ): Promise<TartInspection> {
    const { identity, vmName } = manifest;
    try {
      if ((await this.checkoutNativeState(manifest)) !== "suspended")
        throw new Error("tart_execution_state_not_observed");
      const diskImages = await this.checkoutDiskPaths(manifest);
      const launching = { ...manifest, networkLaunchIntent: true };
      await this.writeManifest(path, launching);
      const child = await execution.fence.launch({
        executable: this.executable,
        home: this.home,
        env: this.env,
        vmName,
        diskImages,
        args: [
          "run",
          "--no-graphics",
          ...diskImages.flatMap((path) => ["--disk", path]),
          vmName,
        ],
      });
      if (!child.pid || child.exitCode !== null)
        throw new Error("tart_execution_native_process_unverified");
      const isolated = execution.fence.isolatedSession?.();
      if (!isolated) this.trackNatChild(vmName, child);
      const directory = join(this.vmRoot, vmName);
      const deadline =
        currentCommandDeadlineMs() ?? Date.now() + IP_DEADLINE_MS;
      while (
        (await lstat(join(directory, tartStateFile)).catch(ignoreMissing)) ||
        (await this.checkoutNativeState(manifest)) !== "running"
      ) {
        if (
          Date.now() >= deadline ||
          child.exitCode !== null ||
          child.signalCode !== null
        )
          throw new Error("tart_execution_resume_not_observed");
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const layers = await this.checkoutLayers(manifest, false);
      await this.checkoutGuest(manifest, "mount", layers);
      const receipt = await this.invokeGuestBootstrap(
        vmName,
        execution.bootstrap,
        "darwin",
      );
      if (
        receipt.status !== "applied" ||
        !matchesBootstrapEvidence(receipt, execution.bootstrap) ||
        (await this.checkoutNativeState(manifest)) !== "running"
      )
        throw new Error("tart_execution_management_unverified");
      await this.writeManifest(path, {
        ...launching,
        checkoutMounted: true,
        bootstrapReceipt: receipt,
      });
      assertCommandActive();
      if (Date.parse(receipt.networkEvidenceExpiresAt) <= Date.now())
        throw new Error("tart_execution_management_evidence_expired");
      await execution.fence.publish(receipt);
      const networkProcess = isolated && {
        pid: child.pid,
        startedAt: isolated.session.startedAt,
        policyHash: isolated.policy.policyHash,
      };
      if (isolated && manifest.instance)
        this.trackIsolatedChild(
          vmName,
          isolated.session,
          isolated.policy,
          manifest.instance,
        );
      await this.writeManifest(path, {
        ...launching,
        checkoutMounted: true,
        bootstrapReceipt: receipt,
        checkoutResume: "active",
        ...(networkProcess && { networkProcess }),
      });
      return this.inspectOwned(identity);
    } catch {
      await execution.fence.contain();
      return unknown(identity, "tart_execution_resume_outcome_unknown");
    }
  }

  private async executionScope(): Promise<string> {
    const [hardware, os, tart, catalog] = await Promise.all([
      runFixedCommand("/usr/sbin/ioreg", [
        "-rd1",
        "-c",
        "IOPlatformExpertDevice",
      ]),
      runFixedCommand("/usr/sbin/sysctl", ["-n", "kern.osversion"]),
      this.runShort(["--version"]),
      this.catalog(() => this.homeIdentity()),
    ]);
    const hardwareId = /"IOPlatformUUID"\s*=\s*"([A-Fa-f0-9-]{36})"/.exec(
      hardware.stdout,
    )?.[1];
    const uid = process.getuid?.();
    const tartVersion = (tart.stdout || tart.stderr).trim();
    if (!hardwareId || uid === undefined || !os.stdout.trim() || !tartVersion)
      throw new Error("tart_execution_host_scope_unknown");
    return hash({
      hardwareId,
      uid,
      osBuild: os.stdout.trim(),
      tartVersion,
      catalog,
    });
  }

  private async checkoutLayers(
    manifest: Manifest,
    create: boolean,
  ): Promise<readonly TartWorkspaceLayer[]> {
    const workspaces = manifest.checkoutDisks?.workspaces;
    if (!workspaces?.length) return [];
    const directory = join(this.vmRoot, manifest.vmName);
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (await realpath(directory)) !== directory
    )
      throw new Error("tart_checkout_vm_directory_changed");
    if (create && (info.mode & 0o077) !== 0) await chmod(directory, 0o700);
    const layers = await this.checkoutFiles.materializeWorkspaces(
      directory,
      workspaces,
      this.checkoutParentRoots(),
      create,
    );
    const assigned = manifest.checkoutWorkspaceVolumes;
    if (!assigned) return layers;
    return layers.map((layer) => {
      if (!("blank" in layer) || !Object.hasOwn(assigned, layer.slotId))
        return layer;
      const volumeId = assigned[layer.slotId];
      if (!volumeId) throw new Error("tart_checkout_blank_volume_missing");
      return { slotId: layer.slotId, path: layer.path, volumeId };
    });
  }

  private async confirmCheckoutMounts(
    path: string,
    expected: Manifest,
  ): Promise<void> {
    const manifest = await this.readManifest(path);
    if (
      manifest?.phase !== "owned" ||
      manifest.checkoutCapture ||
      !sameActionIdentity(manifest.identity, expected.identity)
    )
      throw new Error("tart_checkout_mount_owner_changed");
    if (!manifest.checkoutDisks?.workspaces.length || manifest.checkoutMounted)
      return;
    const layers = await this.checkoutLayers(manifest, false);
    const proof = await this.checkoutGuest(manifest, "mount", layers);
    if ((await this.verifyOwned(manifest)) !== "present")
      throw new Error("tart_checkout_mount_owner_changed");
    await this.writeManifest(path, {
      ...manifest,
      checkoutMounted: true,
      checkoutWorkspaceVolumes: Object.fromEntries(
        proof.slots.map(({ slotId, volumeId }) => [slotId, volumeId]),
      ),
    });
  }

  private async checkoutGuest(
    manifest: Manifest,
    action: "mount" | "quiesce" | "probe",
    layers: readonly TartWorkspaceLayer[],
    retireManagement = false,
    canary?: CheckoutCanary,
  ): Promise<CheckoutGuestProof> {
    const source = await readFile(
      new URL("./tart-guest-bootstrap.cjs", import.meta.url),
      "utf8",
    );
    const challenge = randomUUID();
    const slots = layers.map((layer) =>
      "volumeId" in layer
        ? { slotId: layer.slotId, volumeId: layer.volumeId }
        : { slotId: layer.slotId, blank: layer.blank },
    );
    const result = await this.runInteractive(
      [
        "exec",
        "-i",
        manifest.vmName,
        "/usr/bin/sudo",
        "-n",
        manifest.instance?.guestOS === "linux"
          ? "/usr/local/bin/node"
          : "/opt/homebrew/bin/node",
        "-e",
        tartGuestCheckoutProgram(source),
      ],
      JSON.stringify({
        challenge,
        action,
        slots,
        ...(canary && { canary }),
        ...(retireManagement && {
          retireOwner: createHash("sha256")
            .update(ownerKey(manifest.identity))
            .digest("hex"),
        }),
      }) + "\n",
    );
    const proof = checkoutGuestProofSchema.parse(JSON.parse(result.stdout));
    if (
      proof.challenge !== challenge ||
      (proof.canaryVerified === true) !== (canary !== undefined) ||
      proof.slots.length !== slots.length ||
      new Set(proof.slots.map(({ volumeId }) => volumeId)).size !==
        proof.slots.length ||
      proof.slots.some(({ slotId, volumeId }, index) => {
        const expected = slots[index];
        return (
          expected?.slotId !== slotId ||
          ("volumeId" in expected && expected.volumeId !== volumeId)
        );
      })
    )
      throw new Error("tart_checkout_guest_readback_changed");
    return proof;
  }

  private async captureCheckoutOwned(
    manifestPath: string,
    identity: TartAllocationIdentity,
    current: StoredManifest,
    selection: TartCaptureSelection,
    frozenIdentity: TartAllocationIdentity,
  ): Promise<TartRetainedDisks> {
    if (!(await this.matchesHome(current)))
      throw new Error("tart_checkout_capture_home_changed");
    let capture = current.checkoutCapture;
    if (
      capture &&
      (!sameActionIdentity(capture.identity, frozenIdentity) ||
        canonical(capture.selection) !== canonical(selection))
    )
      throw new Error("tart_checkout_capture_intent_changed");
    const { binding, target } = this.checkoutCaptureLocation(
      current.home,
      frozenIdentity,
      selection,
    );
    if (capture?.phase === "stopped" || capture?.phase === "suspended") {
      const saved = await this.checkoutFiles.readCapture(
        target,
        binding,
        selection,
        capture.phase === "suspended",
      );
      if (saved) {
        if (identity.controlVersion > current.highestControlVersion) {
          const receipt = current.networkCleanupReceipt;
          await this.writeManifest(manifestPath, {
            ...current,
            identity,
            highestControlVersion: identity.controlVersion,
            ...(receipt &&
              sameActionIdentity(receipt.identity, current.identity) && {
                networkCleanupReceipt: { ...receipt, identity },
              }),
          });
        }
        return saved;
      }
    }
    if (frozenIdentity.controlVersion < identity.controlVersion)
      throw new Error("tart_checkout_original_save_unverified");
    if (current.phase !== "owned" || !current.instance || current.project)
      throw new Error("tart_checkout_capture_source_unknown");
    if (selection.system && current.projectTarget)
      throw new Error("tart_checkout_capture_network_fence_unavailable");
    let manifest = current;
    const directory = join(this.vmRoot, manifest.vmName);
    if (await lstat(join(directory, "overlay.asif")).catch(ignoreMissing))
      throw new Error("tart_checkout_stacked_system_unsupported");
    const layers: readonly TartMountedWorkspaceLayer[] = (
      await this.checkoutLayers(manifest, false)
    ).map((layer) => {
      if (!("volumeId" in layer))
        throw new Error("tart_checkout_blank_volume_unconfirmed");
      return layer;
    });
    if (
      selection.workspaceSlotIds.some(
        (id) => !layers.some(({ slotId }) => slotId === id),
      )
    )
      throw new Error("tart_checkout_capture_slot_missing");
    if (
      selection.retainExecution &&
      (current.instance.guestOS !== "darwin" ||
        selection.workspaceSlotIds.length !== layers.length)
    )
      throw new Error(
        "tart_execution_capture_requires_complete_macos_disk_set",
      );
    const native = selection.retainExecution
      ? {
          scope: await this.executionScope(),
          shape: executionShape(manifest.networkPlan, manifest.resources),
        }
      : undefined;
    if (
      capture &&
      canonical(capture.native ?? null) !== canonical(native ?? null)
    )
      throw new Error("tart_execution_capture_host_changed");
    const persist = async (phase: CheckoutCapture["phase"]) => {
      capture = {
        identity: frozenIdentity,
        selection,
        phase,
        ...(native && { native }),
      };
      manifest = {
        ...manifest,
        identity,
        highestControlVersion: identity.controlVersion,
        checkoutCapture: capture,
      };
      await this.writeManifest(manifestPath, manifest);
    };
    if (!capture || capture.phase === "requested") {
      if ((await this.checkoutNativeState(manifest)) !== "running")
        throw new Error("tart_checkout_guest_quiesce_unknown");
      if (!capture) await persist("requested");
      await this.checkoutGuest(manifest, "quiesce", layers, selection.system);
      await persist("quiesced");
    }
    const parked = selection.retainExecution ? "suspended" : "stopped";
    if (capture?.phase === "quiesced") {
      if ((await this.checkoutNativeState(manifest)) !== "running")
        throw new Error("tart_checkout_native_stop_unverified");
      await persist("stopping");
    }
    if (capture?.phase === "stopping") {
      if (manifest.networkPlan.mode !== "trusted_nat") {
        const stopped = await this.revokeNetworkOwned(
          identity,
          manifest.networkPlan,
          undefined,
          parked,
        );
        if (
          stopped.presence !== "present" ||
          stopped.state !== parked ||
          stopped.networkCleanupReceipt?.status !== "removed"
        )
          throw new Error("tart_checkout_network_stop_unverified");
        const refreshed = await this.readManifest(manifestPath);
        if (
          !refreshed ||
          refreshed.phase !== "owned" ||
          !sameActionIdentity(refreshed.identity, identity)
        )
          throw new Error("tart_checkout_network_stop_owner_changed");
        manifest = refreshed;
        await persist(parked);
      } else {
        const child = this.natChildren.get(manifest.vmName);
        if ((await this.checkoutNativeState(manifest)) === "running") {
          if (selection.retainExecution)
            await this.runShort(["suspend", manifest.vmName]);
          else
            await this.runShort([
              "exec",
              manifest.vmName,
              "/usr/bin/sudo",
              "-n",
              "/sbin/shutdown",
              "-h",
              "now",
            ]).catch(async (error: unknown) => {
              // The GuestAgent can disconnect during the guest-initiated shutdown.
              if ((await this.checkoutNativeState(manifest)) !== "stopped")
                throw error;
            });
        }
        const deadline =
          currentCommandDeadlineMs() ?? Date.now() + GUEST_BOOTSTRAP_TIMEOUT_MS;
        while ((await this.checkoutNativeState(manifest)) !== parked) {
          if (Date.now() >= deadline)
            throw new Error("tart_checkout_native_stop_unverified");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (
          child &&
          (!(await settlesWithin(child.exit, RUN_EXIT_MS)) ||
            (await child.exit) !== 0)
        )
          throw new Error("tart_checkout_native_exit_unverified");
        if (!(await userNetExited(manifest, manifestPath, true)))
          throw Error("tart_checkout_nat_exit_unverified");
        await persist(parked);
      }
    }
    const verifyStop = async () => {
      assertCommandActive();
      if ((await this.checkoutNativeState(manifest)) !== parked)
        throw new Error("tart_checkout_write_stop_changed");
      if (
        parked === "stopped" &&
        (await lstat(join(directory, tartStateFile)).catch(ignoreMissing))
      )
        throw new Error("tart_checkout_unexpected_execution_state");
    };
    return this.checkoutFiles.capture(
      target,
      binding,
      directory,
      layers,
      selection,
      parked === "suspended",
      verifyStop,
    );
  }

  private checkoutCaptureLocation(
    home: StoredManifest["home"],
    identity: TartAllocationIdentity,
    selection: TartCaptureSelection,
  ) {
    const binding = hash({ identity, selection, home });
    const target = join(
      this.home,
      ".hitchlet-tart-captures",
      binding.slice("sha256:".length),
    );
    return { binding, target };
  }

  private async readCapturedDisks(
    manifest: StoredManifest,
  ): Promise<TartRetainedDisks | undefined> {
    const capture = manifest.checkoutCapture;
    if (
      !capture ||
      (capture.phase !== "stopped" && capture.phase !== "suspended")
    )
      return;
    const { binding, target } = this.checkoutCaptureLocation(
      manifest.home,
      capture.identity,
      capture.selection,
    );
    return this.checkoutFiles.readCapture(
      target,
      binding,
      capture.selection,
      capture.phase === "suspended",
    );
  }

  private async checkoutNativeState(
    manifest: Manifest,
  ): Promise<"running" | "stopped" | "suspended"> {
    const inventory = await this.inventory();
    const row =
      inventory.status === "complete" &&
      inventory.rows.find(({ Name }) => Name === manifest.vmName);
    const actual = await this.readInstanceIdentity(manifest.vmName);
    if (
      !row ||
      row.Source !== "local" ||
      !manifest.instance ||
      !actual ||
      !sameInstanceIdentity(manifest.instance, actual)
    )
      throw new Error("tart_checkout_native_owner_unknown");
    if (row.State === "running" && row.Running) return "running";
    if (!row.Running && (row.State === "stopped" || row.State === "suspended"))
      return row.State;
    throw new Error("tart_checkout_native_state_unknown");
  }

  private async recordBootstrapReceiptOwned(
    identity: TartAllocationIdentity,
    request: TartGuestBootstrapRequest,
    receipt: TartGuestBootstrapReceipt,
  ): Promise<TartInspection> {
    await this.prepareDirectories();
    const manifestPath = this.manifestPath(identity);
    let manifest = await this.readManifest(manifestPath);
    if (!manifest || !sameOwner(manifest.identity, identity))
      return unknown(identity, "bootstrap_manifest_missing");
    if (!(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    if (
      manifest.phase !== "owned" ||
      !manifest.instance ||
      manifest.checkoutCapture ||
      manifest.highestControlVersion !== identity.controlVersion ||
      !sameActionIdentity(manifest.identity, identity)
    )
      return unknown(identity, "bootstrap_receipt_fence_closed");
    if (
      !manifest.bootstrapRequest ||
      JSON.stringify(manifest.bootstrapRequest) !== JSON.stringify(request) ||
      !sameActionIdentity(request.identity, identity) ||
      !sameActionIdentity(receipt.identity, identity) ||
      receipt.nonce !== request.nonce
    )
      return unknown(identity, "bootstrap_request_receipt_mismatch");
    if (!validBootstrapPublicKeyFingerprints(request))
      return unknown(identity, "bootstrap_client_key_fingerprint_mismatch");
    if (receipt.status === "applied") {
      if (!matchesBootstrapEvidence(receipt, request))
        return unknown(identity, "bootstrap_receipt_evidence_mismatch");
    }
    if (manifest.bootstrapReceipt) {
      if (JSON.stringify(manifest.bootstrapReceipt) === JSON.stringify(receipt))
        return this.inspectOwned(identity);
      if (
        manifest.bootstrapReceipt.status !== "unknown" ||
        receipt.status !== "applied"
      )
        return unknown(identity, "bootstrap_receipt_conflict");
    }
    if ((await this.verifyOwned(manifest)) !== "present")
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    manifest = { ...manifest, bootstrapReceipt: receipt };
    await this.writeManifest(manifestPath, manifest);
    return this.inspectOwned(identity);
  }

  private async bootstrapApplyOwned(
    identity: TartAllocationIdentity,
    request: TartGuestBootstrapRequest,
  ): Promise<TartInspection> {
    await this.prepareDirectories();
    const manifestPath = this.manifestPath(identity);
    let manifest = await this.readManifest(manifestPath);
    if (!manifest || !sameOwner(manifest.identity, identity))
      return unknown(identity, "bootstrap_manifest_missing");
    if (!(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    if (
      manifest.phase !== "owned" ||
      !manifest.instance ||
      manifest.checkoutCapture ||
      manifest.highestControlVersion !== identity.controlVersion ||
      !sameActionIdentity(manifest.identity, identity)
    )
      return unknown(identity, "bootstrap_receipt_fence_closed");
    if (
      (manifest.bootstrapRequest &&
        JSON.stringify(manifest.bootstrapRequest) !==
          JSON.stringify(request)) ||
      !sameActionIdentity(request.identity, identity)
    )
      return unknown(identity, "bootstrap_request_receipt_mismatch");
    if (manifest.projectTarget && !manifest.projectEndpoint)
      return unknown(identity, "guest_project_incomplete");
    if (request.projectVolumeId !== manifest.project?.disk.base.volumeId)
      return unknown(identity, "tart_project_bootstrap_volume_changed");
    if (request.networkEvidence.revisionId !== manifest.networkPlan?.revisionId)
      return unknown(identity, "bootstrap_network_revision_mismatch");
    if (Date.parse(request.networkEvidence.expiresAt) <= Date.now())
      return unknown(identity, "bootstrap_network_evidence_expired");
    if (!validBootstrapPublicKeyFingerprints(request))
      return unknown(identity, "bootstrap_client_key_fingerprint_mismatch");
    if (manifest.bootstrapReceipt?.status === "applied")
      return this.inspectOwned(identity);
    if ((await this.verifyOwned(manifest)) !== "present")
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete");
    const vmName = manifest.vmName;
    const row = inventory.rows.find((item) => item.Name === vmName);
    if (!row || row.Source !== "local")
      return unknown(identity, "owned_vm_missing_from_cli_inventory");
    if (!row.Running) return unknown(identity, "bootstrap_vm_not_running");

    if (!manifest.bootstrapRequest) {
      manifest = { ...manifest, bootstrapRequest: request };
      await this.writeManifest(manifestPath, manifest);
    }
    let receipt: TartGuestBootstrapReceipt;
    try {
      receipt = await this.invokeGuestBootstrap(
        manifest.vmName,
        request,
        manifest.templateRef.guestOS,
      );
    } catch (error) {
      const reason =
        error instanceof Error && error.message === "guest_ssh_port_22_in_use"
          ? error.message
          : "guest_bootstrap_execution_unknown";
      receipt = {
        status: "unknown",
        identity,
        nonce: request.nonce,
        reason,
        observedAt: new Date().toISOString(),
      };
    }
    return this.recordBootstrapReceiptOwned(identity, request, receipt);
  }

  private async invokeGuestBootstrap(
    vmName: string,
    request: TartGuestBootstrapRequest,
    guestOS: "darwin" | "linux",
  ): Promise<TartGuestBootstrapReceipt> {
    const helperSource = await readFile(
      new URL("./tart-guest-bootstrap.cjs", import.meta.url),
      "utf8",
    );
    const script = tartGuestBootstrapProgram(helperSource);
    const result = await this.runInteractive(
      [
        "exec",
        "-i",
        vmName,
        "/usr/bin/sudo",
        "-n",
        guestOS === "linux" ? "/usr/local/bin/node" : "/opt/homebrew/bin/node",
        "-e",
        script,
      ],
      `${JSON.stringify(request)}\n`,
    );
    const output = result.stdout.trim();
    const parsed = tartGuestBootstrapReceiptSchema.parse(JSON.parse(output));
    if (
      parsed.status !== "applied" ||
      parsed.projectVolumeId !== request.projectVolumeId ||
      !sameActionIdentity(parsed.identity, request.identity) ||
      parsed.nonce !== request.nonce
    )
      throw new Error("tart_guest_bootstrap_receipt_mismatch");
    return parsed;
  }

  private async runInteractive(
    args: readonly string[],
    input: string,
  ): Promise<{ stdout: string; stderr: string }> {
    if (this.closed) throw new Error("tart_driver_closed");
    const timeout = commandBudget(
      undefined,
      currentCommandDeadlineMs() === undefined
        ? GUEST_BOOTSTRAP_TIMEOUT_MS
        : Number.POSITIVE_INFINITY,
    );
    if (timeout <= 0) throw new Error("tart_command_deadline_expired");
    return new Promise((resolvePromise, reject) => {
      const child = spawn(this.executable, [...args], {
        cwd: this.home,
        env: this.env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outputSize = 0;
      let failed = false;
      const timer = setTimeout(() => {
        failed = true;
        child.kill("SIGKILL");
      }, timeout);
      const append = (target: Buffer[], chunk: Buffer) => {
        outputSize += chunk.byteLength;
        if (outputSize > MAX_GUEST_BOOTSTRAP_OUTPUT) {
          failed = true;
          child.kill("SIGKILL");
          return;
        }
        target.push(chunk);
      };
      child.stdout.on("data", (chunk: Buffer) => append(stdout, chunk));
      child.stderr.on("data", (chunk: Buffer) => append(stderr, chunk));
      child.once("error", () => {
        failed = true;
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (failed || code !== 0) {
          const errorText = Buffer.concat(stderr).toString("utf8").trim();
          reject(
            new Error(
              errorText === "guest_ssh_port_22_in_use"
                ? errorText
                : "tart_guest_bootstrap_command_failed",
            ),
          );
          return;
        }
        resolvePromise({
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        });
      });
      child.stdin.once("error", () => {
        failed = true;
      });
      child.stdin.end(input);
    });
  }

  private async inspectOwned(
    identity: TartAllocationIdentity,
  ): Promise<TartInspection> {
    await this.prepareDirectories();
    const manifest = await this.readManifest(this.manifestPath(identity));
    const vmName = this.vmName(identity);
    if (!manifest) {
      const inventory = await this.inventory();
      if (inventory.status !== "complete")
        return unknown(identity, "inventory_incomplete");
      if (inventory.names.has(vmName))
        return unknown(identity, "unmanifested_vm_name_collision");
      return {
        presence: "absent",
        identity,
        inventoryCompleteness: "complete",
      };
    }
    if (!sameOwner(manifest.identity, identity))
      return unknown(identity, "manifest_owner_mismatch");
    if (!(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete");
    if (!inventory.names.has(manifest.vmName)) {
      if (manifest.phase === "released") return verifiedAbsence(manifest);
      if (!(await userNetExited(manifest, this.manifestPath(identity))))
        return unknown(identity, "nat_run_exit_unverified");
      if (manifest.checkoutCapture && !(await this.readCapturedDisks(manifest)))
        return unknown(identity, "tart_checkout_capture_unverified");
      if (
        manifest.networkPlan?.mode !== "trusted_nat" &&
        manifest.networkLaunchIntent &&
        manifest.networkCleanupReceipt?.status !== "removed" &&
        manifest.networkCleanupReceipt?.status !== "process_exited" &&
        manifest.networkCleanupReceipt?.status !== "not_started"
      )
        return unknown(identity, "network_process_absence_unverified");
      if (manifest.phase === "clone_intent" || !manifest.instance)
        return unknown(identity, "clone_identity_not_recorded");
      if (manifest.project) {
        const project = await this.projectStorage(manifest);
        if (
          project &&
          (await this.projectFiles.held(manifest.identity, project))
        )
          return {
            presence: "unknown",
            identity,
            reason: "owned_project_disk_remains",
            ...(manifest.networkCleanupReceipt
              ? { networkCleanupReceipt: manifest.networkCleanupReceipt }
              : {}),
          };
      }
      await this.commitReleased(manifest);
      this.ownedRunningVMs.delete(manifest.vmName);
      return verifiedAbsence(manifest);
    }
    if (manifest.phase === "released")
      return unknown(identity, "released_vm_still_present");
    if (manifest.phase === "clone_intent" || !manifest.instance)
      return unknown(identity, "clone_identity_not_recorded");
    if ((await this.verifyOwned(manifest)) !== "present")
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    const row = inventory.rows.find((item) => item.Name === manifest.vmName);
    if (!row || row.Source !== "local")
      return unknown(identity, "owned_vm_missing_from_cli_inventory");
    if (manifest.checkoutResume === "prepared")
      return unknown(identity, "tart_execution_resume_outcome_unknown");
    const observed = await this.readVmConfiguration(manifest.vmName);
    if (!observed)
      return unknown(identity, "owned_vm_configuration_unavailable");
    let ipAddress: string | undefined;
    let sshLoopbackPort: number | undefined;
    if (row.Running) {
      if (
        manifest.checkoutDisks?.workspaces.length &&
        !manifest.checkoutMounted &&
        !manifest.checkoutCapture
      )
        return unknown(identity, "tart_checkout_guest_mount_unverified");
      if (manifest.userNat) {
        const endpoint = await observeUserNet(manifest);
        ipAddress = endpoint?.ipAddress;
        sshLoopbackPort = endpoint?.sshLoopbackPort;
      } else
        try {
          const { stdout } = await this.runShort([
            "ip",
            "--wait",
            "0",
            manifest.vmName,
          ]);
          if (isIPv4(stdout.trim())) ipAddress = stdout.trim();
        } catch {
          /* An IP observation is optional, never readiness. */
        }
      this.ownedRunningVMs.add(manifest.vmName);
    }
    const network = await this.networkObservation(identity, manifest);
    return {
      presence: "present",
      identity: manifest.identity,
      vmName: manifest.vmName,
      state: normalizeVmState(row),
      resources: observed.resources,
      ...(manifest.projectEndpoint && {
        projectEndpoint: manifest.projectEndpoint,
      }),
      bootstrapStatus: !manifest.bootstrapRequest
        ? "not_requested"
        : (manifest.bootstrapReceipt?.status ?? "pending"),
      network,
      ...(ipAddress ? { ipAddress } : {}),
      ...(sshLoopbackPort && { sshLoopbackPort }),
      ...(manifest.bootstrapReceipt
        ? { bootstrapReceipt: manifest.bootstrapReceipt }
        : {}),
      ...(manifest.bootstrapRequest
        ? {
            bootstrapEvidenceExpiresAt:
              manifest.bootstrapRequest.networkEvidence.expiresAt,
          }
        : {}),
      ...(manifest.networkCleanupReceipt
        ? { networkCleanupReceipt: manifest.networkCleanupReceipt }
        : {}),
    };
  }

  private async networkObservation(
    identity: TartAllocationIdentity,
    manifest: Manifest,
  ): Promise<TartNetworkObservation> {
    const plan = manifest.networkPlan;
    if (!plan) return networkUnknown(identity, "network_plan_missing");
    if (!sameActionIdentity(manifest.identity, identity))
      return networkUnknown(identity, "network_operation_fence_mismatch", plan);
    if (plan.mode === "trusted_nat") {
      if (!manifest.instance)
        return networkUnknown(identity, "network_vm_identity_missing", plan);
      return {
        backend: "nat",
        status: "not_enforced",
        identity,
        revisionId: plan.revisionId,
        contractHash: plan.contractHash,
        vm: {
          vmName: manifest.vmName,
          device: manifest.instance.device,
          inode: manifest.instance.inode,
          macAddress: manifest.instance.macAddress,
        },
        observedAt: new Date().toISOString(),
      };
    }
    if (manifest.networkCleanupReceipt)
      return networkUnknown(identity, "network_policy_revoked", plan);
    if (!manifest.networkLaunchIntent)
      return networkUnknown(identity, "network_not_started", plan);
    const running = this.children.get(manifest.vmName);
    if (!running || !manifest.networkProcess)
      return networkUnknown(identity, "network_process_untracked", plan);
    if (
      running.child.exitCode !== null ||
      running.child.pid !== manifest.networkProcess.pid ||
      running.startedAt !== manifest.networkProcess.startedAt ||
      running.policy.policyHash !== manifest.networkProcess.policyHash
    )
      return networkUnknown(
        identity,
        "network_process_identity_mismatch",
        plan,
      );
    let readback;
    try {
      readback = await running.getPolicy();
    } catch {
      return networkUnknown(identity, "network_control_unavailable", plan);
    }
    if (!sameSoftnetPolicy(readback, running.policy))
      return networkUnknown(identity, "network_policy_readback_mismatch", plan);
    const instance = manifest.instance;
    if (!instance)
      return networkUnknown(identity, "network_vm_identity_missing", plan);
    if (!sameInstanceIdentity(running.instance, instance))
      return networkUnknown(identity, "network_vm_instance_mismatch", plan);
    return {
      backend: "softnet",
      status: "policy_match",
      identity,
      revisionId: plan.revisionId,
      contractHash: plan.contractHash,
      policyHash: running.policy.policyHash,
      vm: {
        vmName: manifest.vmName,
        device: instance.device,
        inode: instance.inode,
        macAddress: instance.macAddress,
      },
      process: {
        pid: running.child.pid!,
        startedAt: running.startedAt,
      },
      control: { transport: "unix_stream_fd", connected: true },
      readback,
      observedAt: new Date().toISOString(),
    };
  }

  private async revokeNetworkOwned(
    identity: TartAllocationIdentity,
    network: TartNetworkPlan,
    projectDisposition?: "save" | "discard",
    park: "stopped" | "suspended" = "stopped",
  ): Promise<TartInspection> {
    if (network.mode === "trusted_nat")
      return this.stopNatOwned(identity, network, projectDisposition);
    let expected: ReturnType<typeof compileTartNetworkPolicy>;
    try {
      expected = compileTartNetworkPolicy(network);
    } catch (error) {
      return unknown(
        identity,
        error instanceof Error ? error.message : "tart_network_plan_invalid",
      );
    }
    await this.prepareDirectories();
    const manifestPath = this.manifestPath(identity);
    let manifest = await this.readManifest(manifestPath);
    const vmName = this.vmName(identity);
    if (!manifest) {
      const inventory = await this.inventory();
      if (inventory.status !== "complete")
        return unknown(identity, "inventory_incomplete");
      if (inventory.names.has(vmName))
        return unknown(identity, "unmanifested_vm_name_collision");
      const receipt = notStartedReceipt(identity, network, vmName);
      await this.writeManifest(manifestPath, {
        version: 2,
        identity,
        highestControlVersion: identity.controlVersion,
        vmName,
        home: await this.homeIdentity(),
        phase: "released",
        networkPlan: network,
        networkLaunchIntent: false,
        networkCleanupReceipt: receipt,
      });
      return {
        presence: "absent",
        identity,
        inventoryCompleteness: "complete",
        networkCleanupReceipt: receipt,
      };
    }
    if (!sameOwner(manifest.identity, identity))
      return unknown(identity, "manifest_owner_mismatch");
    if (!(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    if (!acceptsFence(manifest, identity))
      return unknown(identity, "stale_control_fence");
    if (
      !manifest.networkPlan ||
      canonicalTartNetworkPlan(manifest.networkPlan) !==
        canonicalTartNetworkPlan(network)
    )
      return unknown(identity, "network_contract_changed");

    if (manifest.phase === "clone_intent" && manifest.engineStorage) {
      const placed = await this.finishCloneHandoff(
        this.manifestPath(identity),
        manifest,
      );
      if (!placed) return unknown(identity, "clone_handoff_not_verified");
      manifest = placed;
    }

    const savedReceipt = manifest.networkCleanupReceipt;
    if (
      manifest.phase !== "released" &&
      (savedReceipt?.status === "removed" ||
        savedReceipt?.status === "process_exited") &&
      sameActionIdentity(savedReceipt.identity, manifest.identity) &&
      savedReceipt.revisionId === network.revisionId &&
      savedReceipt.contractHash === network.contractHash
    ) {
      const denyPolicy = compileDenyAllNetworkPolicy();
      if (
        !manifest.instance ||
        savedReceipt.vm.vmName !== vmName ||
        savedReceipt.vm.device !== manifest.instance.device ||
        savedReceipt.vm.inode !== manifest.instance.inode ||
        savedReceipt.vm.macAddress !== manifest.instance.macAddress ||
        !manifest.networkProcess ||
        savedReceipt.process.pid !== manifest.networkProcess.pid ||
        savedReceipt.process.startedAt !== manifest.networkProcess.startedAt ||
        (savedReceipt.status === "removed" &&
          (savedReceipt.policyHash !== denyPolicy.policyHash ||
            !sameSoftnetPolicy(savedReceipt.readback, denyPolicy))) ||
        (savedReceipt.status === "process_exited" &&
          savedReceipt.vmStopped !== true)
      )
        return unknown(identity, "network_release_receipt_mismatch");
      const inventory = await this.inventory();
      if (inventory.status !== "complete")
        return unknown(identity, "inventory_incomplete");
      const row = inventory.rows.find((item) => item.Name === vmName);
      const retainedState =
        manifest.checkoutCapture?.phase === "suspended" ? "suspended" : park;
      if (
        row &&
        (row.Source !== "local" ||
          row.Running ||
          row.State !== retainedState ||
          (await this.verifyOwned(manifest)) !== "present")
      )
        return unknown(identity, "network_release_vm_stop_not_verified");
      if (identity.controlVersion > manifest.highestControlVersion) {
        manifest = {
          ...manifest,
          identity,
          highestControlVersion: identity.controlVersion,
          networkCleanupReceipt: { ...savedReceipt, identity },
        };
        await this.writeManifest(manifestPath, manifest);
      }
      return this.inspectOwned(identity);
    }

    if (manifest.phase === "released") {
      const receipt = manifest.networkCleanupReceipt;
      if (!receipt || receipt.status === "unknown")
        return unknown(identity, "network_release_receipt_missing");
      if (identity.controlVersion > manifest.highestControlVersion) {
        const reboundReceipt = { ...receipt, identity };
        manifest = {
          ...manifest,
          identity,
          highestControlVersion: identity.controlVersion,
          networkCleanupReceipt: reboundReceipt,
        };
        await this.writeManifest(manifestPath, manifest);
      }
      return this.inspectOwned(identity);
    }

    if (identity.controlVersion > manifest.highestControlVersion) {
      manifest = {
        ...manifest,
        identity,
        highestControlVersion: identity.controlVersion,
      };
      await this.writeManifest(manifestPath, manifest);
    } else if (!sameActionIdentity(manifest.identity, identity)) {
      return unknown(identity, "operation_fence_mismatch");
    }

    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete");
    const row = inventory.rows.find((item) => item.Name === vmName);
    if (!row) {
      if (manifest.networkLaunchIntent)
        return unknown(identity, "network_process_absence_unverified");
      const receipt = notStartedReceipt(identity, network, vmName);
      if (
        manifest.project &&
        manifest.instance &&
        manifest.phase !== "clone_intent"
      ) {
        await this.writeManifest(manifestPath, {
          ...manifest,
          networkCleanupReceipt: receipt,
        });
        return this.inspectOwned(identity);
      }
      const released = {
        ...toTombstone(manifest),
        identity,
        highestControlVersion: identity.controlVersion,
        networkPlan: network,
        networkLaunchIntent: false,
        networkCleanupReceipt: receipt,
      };
      await this.writeManifest(manifestPath, released);
      return {
        presence: "absent",
        identity,
        inventoryCompleteness: "complete",
        networkCleanupReceipt: receipt,
      };
    }
    if (
      row.Source !== "local" ||
      (await this.verifyOwned(manifest)) !== "present"
    )
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    if (!manifest.networkLaunchIntent) {
      if (row.Running)
        return unknown(identity, "network_vm_running_without_owned_process");
      const receipt = notStartedReceipt(identity, network, vmName);
      manifest = { ...manifest, networkCleanupReceipt: receipt };
      await this.writeManifest(manifestPath, manifest);
      return this.inspectOwned(identity);
    }
    const running = this.children.get(vmName);
    const nativeProcess = manifest.networkProcess;
    if (!running || !nativeProcess)
      return unknown(identity, "network_process_untracked");
    if (
      !row.Running ||
      running.child.exitCode !== null ||
      running.child.pid !== nativeProcess.pid ||
      running.startedAt !== nativeProcess.startedAt ||
      nativeProcess.policyHash !== expected.policyHash ||
      running.policy.policyHash !== expected.policyHash
    )
      return unknown(identity, "network_process_identity_mismatch");
    const instance = manifest.instance;
    if (!instance || !sameInstanceIdentity(running.instance, instance))
      return unknown(identity, "network_vm_identity_mismatch");

    await this.flushProject(manifest, projectDisposition);
    const denyPolicy = compileDenyAllNetworkPolicy();
    let readback;
    try {
      readback = await running.getPolicy();
      if (sameSoftnetPolicy(readback, expected)) {
        await running.setPolicy(denyPolicy.allow, denyPolicy.block);
        readback = await running.getPolicy();
      }
    } catch {
      if (park === "suspended")
        return unknown(identity, "network_suspend_policy_unverified");
      return this.stopAfterNetworkControlFailure(
        identity,
        network,
        vmName,
        manifestPath,
        manifest,
        running,
        nativeProcess,
        instance,
      );
    }
    if (!sameSoftnetPolicy(readback, denyPolicy))
      return unknown(identity, "network_deny_policy_not_verified");

    try {
      await this.runShort(
        park === "suspended"
          ? ["suspend", vmName]
          : ["stop", "--timeout", "5", vmName],
      );
    } catch (error) {
      return unknown(
        identity,
        error instanceof Error ? error.message : "tart_graceful_stop_unknown",
      );
    }
    const exitTimeout = commandBudget(undefined, RUN_EXIT_MS);
    if (exitTimeout <= 0 || !(await settlesWithin(running.exit, exitTimeout)))
      return unknown(identity, "network_process_exit_unverified");
    const exit = await running.exit;
    if (exit.code !== 0 || exit.signal !== null)
      return unknown(identity, "network_process_not_gracefully_stopped");
    const afterStop = await this.inventory();
    if (afterStop.status !== "complete")
      return unknown(identity, "inventory_incomplete_after_network_stop");
    const stopped = afterStop.rows.find((item) => item.Name === vmName);
    if (
      !stopped ||
      stopped.Source !== "local" ||
      stopped.Running ||
      stopped.State !== park
    )
      return unknown(identity, "vm_stop_not_verified");

    const receipt: TartNetworkCleanupReceipt = {
      backend: "softnet",
      status: "removed",
      identity,
      revisionId: network.revisionId,
      contractHash: network.contractHash,
      policyHash: denyPolicy.policyHash,
      vm: {
        vmName,
        device: instance.device,
        inode: instance.inode,
        macAddress: instance.macAddress,
      },
      process: { pid: nativeProcess.pid, startedAt: nativeProcess.startedAt },
      processExitObserved: true,
      readback,
      observedAt: new Date().toISOString(),
    };
    manifest = { ...manifest, networkCleanupReceipt: receipt };
    await this.writeManifest(manifestPath, manifest);
    return this.inspectOwned(identity);
  }

  private async stopAfterNetworkControlFailure(
    identity: TartAllocationIdentity,
    network: TartNetworkPlan,
    vmName: string,
    manifestPath: string,
    manifest: Manifest,
    running: RunningChild,
    nativeProcess: NonNullable<Manifest["networkProcess"]>,
    instance: NonNullable<Manifest["instance"]>,
  ): Promise<TartInspection> {
    try {
      await this.runShort(["stop", "--timeout", "5", vmName]);
    } catch {
      return unknown(identity, "network_control_unavailable");
    }
    const exitTimeout = commandBudget(undefined, RUN_EXIT_MS);
    if (exitTimeout <= 0 || !(await settlesWithin(running.exit, exitTimeout)))
      return unknown(identity, "network_process_exit_unverified");
    const exit = await running.exit;
    if (exit.code !== 0 || exit.signal !== null)
      return unknown(identity, "network_process_not_gracefully_stopped");
    const afterStop = await this.inventory();
    if (afterStop.status !== "complete")
      return unknown(identity, "inventory_incomplete_after_network_stop");
    const stopped = afterStop.rows.find((item) => item.Name === vmName);
    if (
      !stopped ||
      stopped.Source !== "local" ||
      stopped.Running ||
      stopped.State !== "stopped"
    )
      return unknown(identity, "vm_stop_not_verified");
    const observedInstance = await this.readInstanceIdentity(vmName);
    if (!observedInstance || !sameInstanceIdentity(instance, observedInstance))
      return unknown(identity, "network_vm_identity_mismatch_after_stop");

    const receipt: TartNetworkCleanupReceipt = {
      backend: "softnet",
      status: "process_exited",
      identity,
      revisionId: network.revisionId,
      contractHash: network.contractHash,
      vm: {
        vmName,
        device: instance.device,
        inode: instance.inode,
        macAddress: instance.macAddress,
      },
      process: { pid: nativeProcess.pid, startedAt: nativeProcess.startedAt },
      processExitObserved: true,
      vmStopped: true,
      observedAt: new Date().toISOString(),
    };
    await this.writeManifest(manifestPath, {
      ...manifest,
      networkCleanupReceipt: receipt,
    });
    return this.inspectOwned(identity);
  }

  private async destroyOwned(
    identity: TartAllocationIdentity,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection> {
    await this.prepareDirectories();
    let manifest = await this.readManifest(this.manifestPath(identity));
    const vmName = this.vmName(identity);
    if (!manifest) {
      const inventory = await this.inventory();
      if (inventory.status !== "complete")
        return unknown(identity, "inventory_incomplete");
      if (inventory.names.has(vmName))
        return unknown(identity, "unmanifested_vm_name_collision");
      await this.writeManifest(this.manifestPath(identity), {
        version: 2,
        identity,
        highestControlVersion: identity.controlVersion,
        vmName,
        home: await this.homeIdentity(),
        phase: "released",
      });
      return {
        presence: "absent",
        identity,
        inventoryCompleteness: "complete",
      };
    }
    if (!sameOwner(manifest.identity, identity))
      return unknown(identity, "manifest_owner_mismatch");
    if (!(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    if (!acceptsFence(manifest, identity))
      return unknown(identity, "stale_control_fence");
    if (manifest.phase === "clone_intent" && manifest.engineStorage) {
      const placed = await this.finishCloneHandoff(
        this.manifestPath(identity),
        manifest,
      );
      if (!placed) return unknown(identity, "clone_handoff_not_verified");
      manifest = placed;
    }

    if (
      manifest.networkPlan &&
      manifest.networkPlan.mode !== "trusted_nat" &&
      manifest.networkCleanupReceipt?.status !== "removed" &&
      manifest.networkCleanupReceipt?.status !== "process_exited" &&
      manifest.networkCleanupReceipt?.status !== "not_started"
    )
      return unknown(identity, "network_cleanup_not_verified");
    if (manifest.phase === "released") {
      if (identity.controlVersion > manifest.highestControlVersion) {
        manifest = {
          ...manifest,
          identity,
          highestControlVersion: identity.controlVersion,
        };
        await this.writeManifest(this.manifestPath(identity), manifest);
      }
      return this.inspectOwned(identity);
    }
    if (manifest.phase === "clone_intent" || !manifest.instance)
      return unknown(identity, "clone_identity_not_recorded");
    if (manifest.checkoutCapture && !(await this.readCapturedDisks(manifest)))
      return unknown(identity, "tart_checkout_capture_unverified");

    manifest = {
      ...manifest,
      identity,
      highestControlVersion: identity.controlVersion,
      phase: "deleting",
    };
    await this.writeManifest(this.manifestPath(identity), manifest);
    let inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete");
    if (!inventory.names.has(vmName)) {
      if (!(await this.stopRunChild(vmName, manifest)))
        return unknown(identity, "run_process_exit_not_observed");
      await this.returnProject(manifest, projectDisposition);
      await this.commitReleased(manifest);
      this.ownedRunningVMs.delete(vmName);
      return verifiedAbsence(manifest);
    }
    if ((await this.verifyOwned(manifest)) !== "present")
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    const row = inventory.rows.find((item) => item.Name === vmName);
    if (!row || row.Source !== "local")
      return unknown(identity, "owned_vm_missing_from_cli_inventory");
    if (row.Running)
      return unknown(identity, "vm_running_after_network_revoke");
    if (!(await this.stopRunChild(vmName, manifest)))
      return unknown(identity, "run_process_exit_not_observed");
    inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete_after_stop");
    const stoppedRow = inventory.rows.find((item) => item.Name === vmName);
    if (
      !stoppedRow ||
      stoppedRow.Source !== "local" ||
      stoppedRow.Running ||
      (stoppedRow.State !== "stopped" &&
        !(
          manifest.checkoutCapture?.phase === "suspended" &&
          stoppedRow.State === "suspended"
        ))
    )
      return unknown(identity, "vm_stop_not_verified");
    if ((await this.verifyOwned(manifest)) !== "present")
      return unknown(identity, "owned_vm_identity_changed_before_delete");
    await this.runShort(["delete", vmName]);
    inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete_after_delete");
    if (inventory.names.has(vmName))
      return unknown(identity, "deletion_absence_not_verified");
    await this.returnProject(manifest, projectDisposition);
    await this.commitReleased(manifest);
    this.ownedRunningVMs.delete(vmName);
    return verifiedAbsence(manifest);
  }

  private async finishCloneHandoff(
    path: string,
    manifest: Manifest,
  ): Promise<Manifest | undefined> {
    const instance = manifest.instance;
    if (
      !instance ||
      !manifest.engineStorage ||
      this.home === this.catalogHome ||
      !(await this.matchesHome(manifest))
    )
      return undefined;
    const source = join(this.catalogHome, "vms", manifest.vmName);
    const target = join(this.vmRoot, manifest.vmName);
    const entry = async (path: string) =>
      lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
    try {
      const [inCatalog, atTarget] = await Promise.all([
        entry(source),
        entry(target),
      ]);
      if (inCatalog) {
        const sourceInventory = await this.catalog(() => this.inventory());
        const sourceRow =
          sourceInventory.status === "complete"
            ? sourceInventory.rows.find(({ Name }) => Name === manifest.vmName)
            : undefined;
        if (sourceRow?.State !== "stopped" || sourceRow.Running)
          return undefined;
        const observed = await this.catalog(() =>
          this.readInstanceIdentity(manifest.vmName),
        );
        const destination = await lstat(this.vmRoot);
        if (
          atTarget ||
          !inCatalog.isDirectory() ||
          destination.dev !== inCatalog.dev ||
          !observed ||
          !sameInstanceIdentity(observed, instance)
        )
          return undefined;
        await rename(source, target);
      } else if (!atTarget?.isDirectory()) return undefined;
      const placed = await this.readInstanceIdentity(manifest.vmName);
      if (
        !placed ||
        !sameInstanceIdentity(placed, instance) ||
        (await entry(source))
      )
        return undefined;
      const owned: Manifest = { ...manifest, phase: "owned" };
      await this.writeManifest(path, owned);
      return owned;
    } catch {
      return undefined;
    }
  }

  private async prepareDirectories(): Promise<void> {
    if (this.home === this.catalogHome) {
      await mkdir(this.home, { recursive: true, mode: 0o700 });
      await mkdir(this.vmRoot, { recursive: true, mode: 0o700 });
    } else {
      const root = await lstat(this.home);
      if (!root.isDirectory() || (root.mode & 0o077) !== 0)
        throw new Error("tart_storage_home_replaced");
      for (const nativePath of [
        this.vmRoot,
        join(this.home, "tmp"),
        join(this.home, "cache"),
      ]) {
        await mkdir(nativePath, { mode: 0o700 }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          },
        );
        const dir = await lstat(nativePath);
        if (
          !dir.isDirectory() ||
          dir.dev !== root.dev ||
          (dir.mode & 0o022) !== 0
        )
          throw new Error("tart_storage_directory_replaced");
      }
    }
    await mkdir(this.manifestRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.registryRoot, { recursive: true, mode: 0o700 });
    const [homeStat, manifestStat, registryStat] = await Promise.all([
      stat(this.home),
      stat(this.manifestRoot),
      stat(this.registryRoot),
    ]);
    if (
      (homeStat.mode & 0o077) !== 0 ||
      (manifestStat.mode & 0o077) !== 0 ||
      (registryStat.mode & 0o077) !== 0
    )
      throw new Error("tart_private_directory_permissions_required");
  }

  private async homeIdentity(): Promise<{
    path: string;
    device: string;
    inode: string;
  }> {
    const directory = await lstat(this.home);
    if (!directory.isDirectory()) throw new Error("tart_home_identity_changed");
    return {
      path: this.home,
      device: String(directory.dev),
      inode: String(directory.ino),
    };
  }

  private async matchesHome(manifest: HomeBound): Promise<boolean> {
    const current = await this.homeIdentity().catch(() => undefined);
    return (
      current?.path === manifest.home.path &&
      current.device === manifest.home.device &&
      current.inode === manifest.home.inode
    );
  }

  private vmName(identity: TartAllocationIdentity): string {
    const key = createHash("sha256")
      .update(ownerKey(identity))
      .digest("hex")
      .slice(0, 32);
    return `hitchlet-${key}`;
  }

  private manifestPath(identity: TartAllocationIdentity): string {
    const key = createHash("sha256").update(ownerKey(identity)).digest("hex");
    return join(this.manifestRoot, `${key}.json`);
  }

  private async readManifest(
    path: string,
  ): Promise<StoredManifest | undefined> {
    try {
      return manifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw new Error("tart_manifest_unreadable");
    }
  }

  private async commitReleased(manifest: Manifest): Promise<void> {
    const path = this.manifestPath(manifest.identity);
    await this.writeManifest(path, toTombstone(manifest));
    if (manifest.userNetSession) await rm(path + ".net-exit", { force: true });
  }

  private async writeManifest(
    path: string,
    manifest: StoredManifest,
  ): Promise<void> {
    const tmp = `${path}.${randomUUID()}.tmp`;
    const file = await open(tmp, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(manifest)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await rename(tmp, path);
      const directory = await open(dirname(path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  private templateRegistryPath(name: string): string {
    const filename = createHash("sha256").update(name).digest("hex");
    return join(this.registryRoot, `${filename}.json`);
  }

  private async readTemplateRegistry(
    name: string,
  ): Promise<TemplateRegistryRecord | undefined> {
    const record = await this.readTemplateRegistryByPath(
      this.templateRegistryPath(name),
    );
    return record?.templateRef.name === name ? record : undefined;
  }

  private async readTemplateRegistryByPath(
    path: string,
  ): Promise<TemplateRegistryRecord | undefined> {
    try {
      const parsed = templateRegistrySchema.safeParse(
        JSON.parse(await readFile(path, "utf8")),
      );
      return parsed.success ? parsed.data : undefined;
    } catch (error) {
      if (isMissing(error)) return undefined;
      return undefined;
    }
  }

  private async writeTemplateRegistry(
    name: string,
    record: TemplateRegistryRecord,
  ): Promise<void> {
    const path = this.templateRegistryPath(name);
    const temporary = `${path}.${randomUUID()}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(record)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await rename(temporary, path);
      const directory = await open(dirname(path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  private async templateFilesUnchanged(
    record: TemplateRegistryRecord,
  ): Promise<boolean> {
    if (record.files.length !== TEMPLATE_BUNDLE_FILES.length) return false;
    for (const proof of record.files) {
      try {
        const filePath = join(this.vmRoot, record.templateRef.name, proof.name);
        const link = await lstat(filePath, { bigint: true });
        if (!link.isFile() || link.isSymbolicLink()) return false;
        const current = await stat(filePath, { bigint: true });
        if (
          String(current.dev) !== proof.device ||
          String(current.ino) !== proof.inode ||
          String(current.size) !== proof.size ||
          String(current.mtimeNs) !== proof.mtimeNs
        )
          return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  private async inventory(
    deadlineMs?: number,
  ): Promise<
    | { status: "complete"; names: Set<string>; rows: InventoryRow[] }
    | { status: "unknown" }
  > {
    try {
      const { stdout } = await this.runShort(
        ["list", "--source", "local", "--format", "json"],
        commandBudget(deadlineMs),
      );
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) return { status: "unknown" };
      const rows = parsed.map((row) => {
        if (
          typeof row !== "object" ||
          row === null ||
          typeof (row as Record<string, unknown>).Name !== "string" ||
          typeof (row as Record<string, unknown>).Source !== "string" ||
          typeof (row as Record<string, unknown>).Running !== "boolean" ||
          typeof (row as Record<string, unknown>).State !== "string"
        )
          throw new Error("inventory_shape");
        return row as InventoryRow;
      });
      if (
        rows.some((row) => row.Source !== "local") ||
        new Set(rows.map((row) => row.Name)).size !== rows.length
      )
        return { status: "unknown" };
      const diskNames = await readdir(this.vmRoot, { withFileTypes: true });
      const names = diskNames
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      const cliNames = rows.map((row) => row.Name).sort();
      if (JSON.stringify(names) !== JSON.stringify(cliNames))
        return { status: "unknown" };
      return { status: "complete", names: new Set(names), rows };
    } catch {
      return { status: "unknown" };
    }
  }

  private async readInstanceIdentity(
    vmName: string,
  ): Promise<TartInstanceIdentity | undefined> {
    try {
      const directory = join(this.vmRoot, vmName);
      const [directoryStat, configText] = await Promise.all([
        lstat(directory),
        readFile(join(directory, "config.json"), "utf8"),
      ]);
      if (!directoryStat.isDirectory()) return undefined;
      const parsed: unknown = JSON.parse(configText);
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const config = parsed as Record<string, unknown>;
      if (
        typeof config.macAddress !== "string" ||
        !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(config.macAddress) ||
        (config.os !== "darwin" && config.os !== "linux") ||
        config.arch !== "arm64"
      )
        return undefined;
      return {
        device: String(directoryStat.dev),
        inode: String(directoryStat.ino),
        macAddress: config.macAddress.toLowerCase(),
        guestOS: config.os,
        arch: "arm64",
      };
    } catch {
      return undefined;
    }
  }

  private async readVmConfiguration(
    vmName: string,
  ): Promise<{ resources: TartResourceSpec } | undefined> {
    try {
      const config: unknown = JSON.parse(
        await readFile(join(this.vmRoot, vmName, "config.json"), "utf8"),
      );
      if (typeof config !== "object" || config === null) return undefined;
      const value = config as Record<string, unknown>;
      const parsed = tartResourceSpecSchema.safeParse({
        cpus: value.cpuCount,
        memoryMiB:
          typeof value.memorySize === "number"
            ? value.memorySize / (1024 * 1024)
            : undefined,
      });
      return parsed.success ? { resources: parsed.data } : undefined;
    } catch {
      return undefined;
    }
  }

  private async readTemplateFacts(
    templateName: string,
  ): Promise<TemplateFacts | undefined> {
    try {
      const path = join(this.vmRoot, templateName);
      const [directoryStat, configText] = await Promise.all([
        stat(path),
        readFile(join(path, "config.json"), "utf8"),
      ]);
      const parsed: unknown = JSON.parse(configText);
      if (typeof parsed !== "object" || parsed === null) return undefined;
      const config = parsed as Record<string, unknown>;
      if (
        (config.os !== "darwin" && config.os !== "linux") ||
        config.arch !== "arm64" ||
        typeof config.macAddress !== "string" ||
        !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(config.macAddress)
      )
        return undefined;
      return {
        ref: {
          source: "local",
          name: templateName,
          guestOS: config.os,
          guestArch: "arm64",
          configSha256: createHash("sha256").update(configText).digest("hex"),
        },
        identity: {
          device: String(directoryStat.dev),
          inode: String(directoryStat.ino),
          macAddress: config.macAddress.toLowerCase(),
        },
      };
    } catch {
      return undefined;
    }
  }

  private async verifyOwned(
    manifest: Manifest,
  ): Promise<"present" | "absent" | "unknown"> {
    const inventory = await this.inventory();
    if (inventory.status !== "complete") return "unknown";
    if (!inventory.names.has(manifest.vmName)) return "absent";
    if (!manifest.instance) return "unknown";
    const instance = await this.readInstanceIdentity(manifest.vmName);
    if (!instance || !sameInstanceIdentity(manifest.instance, instance))
      return "unknown";
    return "present";
  }

  private async runShort(
    args: readonly string[],
    timeout = SHORT_COMMAND_MS,
  ): Promise<{ stdout: string; stderr: string }> {
    const boundedTimeout = Math.floor(
      Math.min(
        timeout,
        (currentCommandDeadlineMs() ?? Number.POSITIVE_INFINITY) - Date.now(),
      ),
    );
    if (boundedTimeout <= 0) throw new Error("tart_command_deadline_expired");
    try {
      return await execFileAsync(this.executable, [...args], {
        cwd: this.home,
        env: this.env,
        shell: false,
        timeout: Number.isFinite(boundedTimeout) ? boundedTimeout : 0,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT,
        encoding: "utf8",
      });
    } catch {
      throw new Error("tart_cli_command_failed");
    }
  }

  private async projectStorage(manifest: Manifest) {
    if (!manifest.project) return;
    const storage = manifest.project.storage;
    const observed = await this.storageAt(storage.path);
    if (
      observed?.backingId !== storage.backingId ||
      observed.kind !== storage.kind
    )
      throw new Error("Tart project storage backing changed");
    return manifest.project;
  }

  private async flushProject(
    manifest: Manifest,
    disposition?: "save" | "discard",
  ): Promise<void> {
    const volumeId = manifest.project?.disk.base.volumeId;
    if (
      disposition !== "save" ||
      !volumeId ||
      manifest.bootstrapReceipt?.status !== "applied"
    )
      return;
    const exec = (action: string) =>
      this.runInteractive(
        [
          "exec",
          "-i",
          manifest.vmName,
          "/usr/bin/sudo",
          "-n",
          "/usr/sbin/diskutil",
          action,
          ...(action === "info" ? ["-plist"] : []),
          volumeId,
        ],
        "",
      );
    const { stdout } = await exec("info");
    const mount = /<key>MountPoint<\/key>\s*<string>([^<]+)<\/string>/u.exec(
      stdout,
    )?.[1];
    if (mount !== undefined) {
      if (mount !== "/Volumes/HitchletProject")
        throw new Error("Tart project mount changed");
      await exec("unmount");
    }
  }

  private async returnProject(
    manifest: Manifest,
    disposition?: "save" | "discard",
  ): Promise<void> {
    const project = await this.projectStorage(manifest);
    if (project)
      await this.projectFiles.release(
        manifest.identity,
        project,
        disposition ?? project.disk.disposition,
      );
  }

  private async startNatRun(
    vmName: string,
    manifestPath: string,
    manifest: Manifest,
  ): Promise<void> {
    if (this.closed) throw new Error("tart_driver_closed");
    if (this.natChildren.has(vmName))
      throw new Error("nat_run_already_in_flight");
    const project = await this.projectStorage(manifest);
    const diskArgs = project
      ? ["--disk", await this.projectFiles.prepare(manifest.identity, project)]
      : (await this.checkoutDiskPaths(manifest)).flatMap((path) => [
          "--disk",
          path,
        ]);
    if (!(await userNetExited(manifest, manifestPath, true)))
      throw new Error("nat_run_exit_unverified");
    if (manifest.userNat) {
      await checkUserNetLauncher();
      manifest.userNetSession = randomUUID();
    }
    await this.writeManifest(manifestPath, {
      ...manifest,
      networkLaunchIntent: true,
      ...(manifest.checkoutDisks?.workspaces.length && {
        checkoutMounted: false,
      }),
    });
    const child = manifest.userNat
      ? launchUserNet(
          manifest,
          manifestPath,
          this.executable,
          diskArgs,
          this.home,
          this.env,
        )
      : spawn(this.executable, ["run", "--no-graphics", ...diskArgs, vmName], {
          cwd: this.home,
          env: this.env,
          shell: false,
          stdio: "ignore",
        });
    this.trackNatChild(vmName, child);
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
  }

  private async checkoutDiskPaths(manifest: Manifest): Promise<string[]> {
    const layers = await this.checkoutLayers(manifest, true);
    if (layers.some(({ path }) => path.includes(":")))
      throw new Error("tart_checkout_workspace_path_invalid");
    return layers.map(({ path }) => path);
  }

  private trackNatChild(vmName: string, child: ChildProcess): void {
    const exit = new Promise<number | null>((resolve) =>
      child.once("close", resolve),
    );
    this.natChildren.set(vmName, { child, exit });
    void exit.then(() => {
      if (this.natChildren.get(vmName)?.child === child)
        this.natChildren.delete(vmName);
    });
  }

  /** Stop only the exact manifested VM; no firewall/control-FD receipt exists for NAT. */
  private async stopNatOwned(
    identity: TartAllocationIdentity,
    network: TartNetworkPlan,
    projectDisposition?: "save" | "discard",
  ): Promise<TartInspection> {
    await this.prepareDirectories();
    const manifestPath = this.manifestPath(identity);
    let manifest = await this.readManifest(manifestPath);
    if (!manifest) return this.inspectOwned(identity);
    if (!sameOwner(manifest.identity, identity))
      return unknown(identity, "manifest_owner_mismatch");
    if (!(await this.matchesHome(manifest)))
      return unknown(identity, "tart_home_identity_changed");
    if (!acceptsFence(manifest, identity))
      return unknown(identity, "stale_control_fence");
    if (
      !manifest.networkPlan ||
      canonicalTartNetworkPlan(manifest.networkPlan) !==
        canonicalTartNetworkPlan(network)
    )
      return unknown(identity, "network_contract_changed");
    if (manifest.phase === "clone_intent" && manifest.engineStorage) {
      const placed = await this.finishCloneHandoff(
        this.manifestPath(identity),
        manifest,
      );
      if (!placed) return unknown(identity, "clone_handoff_not_verified");
      manifest = placed;
    }

    if (manifest.phase === "released") {
      if (identity.controlVersion > manifest.highestControlVersion)
        await this.writeManifest(manifestPath, {
          ...manifest,
          identity,
          highestControlVersion: identity.controlVersion,
        });
      return this.inspectOwned(identity);
    }
    if (!manifest.instance)
      return unknown(identity, "clone_identity_not_recorded");
    if (manifest.checkoutCapture) {
      if (!(await this.readCapturedDisks(manifest)))
        return unknown(identity, "tart_checkout_capture_unverified");
      return this.inspectOwned(identity);
    }
    if (
      identity.controlVersion === manifest.highestControlVersion &&
      !sameActionIdentity(manifest.identity, identity)
    )
      return unknown(identity, "operation_fence_mismatch");
    manifest = {
      ...manifest,
      identity,
      highestControlVersion: identity.controlVersion,
    };
    await this.writeManifest(manifestPath, manifest);
    const inventory = await this.inventory();
    if (inventory.status !== "complete")
      return unknown(identity, "inventory_incomplete");
    const row = inventory.rows.find((item) => item.Name === manifest.vmName);
    if (!row) return this.inspectOwned(identity);
    if (
      row.Source !== "local" ||
      (await this.verifyOwned(manifest)) !== "present"
    )
      return unknown(identity, "owned_vm_identity_or_inventory_mismatch");
    if (row.Running) {
      await this.flushProject(manifest, projectDisposition);
      await this.runShort(["stop", manifest.vmName]);
    }
    if (!(await this.stopRunChild(manifest.vmName, manifest)))
      return unknown(identity, "run_process_exit_not_observed");
    const stopped = await this.inventory();
    if (stopped.status !== "complete")
      return unknown(identity, "inventory_incomplete_after_stop");
    const current = stopped.rows.find((item) => item.Name === manifest.vmName);
    if (
      !current ||
      current.Source !== "local" ||
      current.Running ||
      current.State !== "stopped" ||
      (await this.verifyOwned(manifest)) !== "present"
    )
      return unknown(identity, "vm_stop_not_verified");
    return this.inspectOwned(identity);
  }

  private async startRun(
    vmName: string,
    identity: TartAllocationIdentity,
    networkPlan: TartNetworkPlan,
    policy: ReturnType<typeof compileTartNetworkPolicy>,
    manifestPath: string,
    manifest: Manifest,
    instance: TartInstanceIdentity,
  ): Promise<RunningChild> {
    if (this.closed) throw new Error("tart_driver_closed");
    const existing = this.children.get(vmName);
    if (existing) {
      if (
        existing.policy.policyHash !== policy.policyHash ||
        !sameInstanceIdentity(existing.instance, instance)
      )
        throw new Error("network_process_binding_mismatch");
      const readback = await existing.getPolicy();
      if (!sameSoftnetPolicy(readback, policy))
        throw new Error("network_policy_readback_mismatch");
      return existing;
    }
    if ((currentCommandDeadlineMs() ?? Number.POSITIVE_INFINITY) <= Date.now())
      throw new Error("tart_command_deadline_expired");
    if (!this.networkAdapter)
      throw new Error("tart_network_adapter_unavailable");
    if (manifest.networkLaunchIntent)
      throw new Error("network_launch_outcome_unknown");

    const project = await this.projectStorage(manifest);
    const projectImage = project
      ? await this.projectFiles.prepare(manifest.identity, project)
      : undefined;
    const diskImages = await this.checkoutDiskPaths(manifest);
    const launching = {
      ...manifest,
      networkLaunchIntent: true,
      ...(diskImages.length > 0 && { checkoutMounted: false }),
    };
    await this.writeManifest(manifestPath, launching);
    const session = await this.networkAdapter.launch({
      ...(projectImage ? { projectImage } : {}),
      ...(diskImages.length > 0 && { diskImages }),
      executable: this.executable,
      home: this.home,
      env: this.env,
      vmName,
      policy,
    });
    if (!session.child.pid) {
      session.child.kill("SIGINT");
      throw new Error("tart_network_process_identity_unavailable");
    }
    const running = this.trackIsolatedChild(vmName, session, policy, instance);
    const processManifest = {
      ...launching,
      networkProcess: {
        pid: session.child.pid,
        startedAt: session.startedAt,
        policyHash: policy.policyHash,
      },
    };
    await this.writeManifest(manifestPath, processManifest);
    const readback = await session.getPolicy();
    if (!sameSoftnetPolicy(readback, policy)) {
      await this.stopRunChild(vmName);
      throw new Error("network_policy_readback_mismatch");
    }
    if (
      !sameOwner(identity, manifest.identity) ||
      canonicalTartNetworkPlan(processManifest.networkPlan) !==
        canonicalTartNetworkPlan(networkPlan)
    )
      throw new Error("network_manifest_binding_mismatch");
    return running;
  }

  private trackIsolatedChild(
    vmName: string,
    session: TartNetworkSession,
    policy: ReturnType<typeof compileTartNetworkPolicy>,
    instance: TartInstanceIdentity,
  ): RunningChild {
    const running: RunningChild = { ...session, policy, instance };
    this.children.set(vmName, running);
    void session.exit.then(() => {
      if (this.children.get(vmName)?.child === session.child)
        this.children.delete(vmName);
    });
    return running;
  }

  private async discoverIp(
    vmName: string,
    manifest: Manifest,
  ): Promise<string | undefined> {
    const deadline = currentCommandDeadlineMs() ?? Date.now() + IP_DEADLINE_MS;
    while (Date.now() < deadline) {
      const current = await this.inventory(deadline);
      if (current.status !== "complete" || !current.names.has(vmName))
        return undefined;
      const row = current.rows.find((item) => item.Name === vmName);
      if (
        manifest.userNat &&
        (await userNetExited(manifest, this.manifestPath(manifest.identity)))
      )
        return undefined;
      if (row?.Running && manifest.userNat) {
        const endpoint = await observeUserNet(manifest);
        if (endpoint) return endpoint.ipAddress;
      } else if (row?.Running) {
        try {
          const { stdout } = await this.runShort(
            ["ip", "--wait", "0", vmName],
            commandBudget(deadline),
          );
          const address = stdout.trim();
          if (
            /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) &&
            address.split(".").every((part) => Number(part) <= 255)
          )
            return address;
        } catch {
          // IP discovery is read-only and retried within the fixed deadline.
        }
      }
      if (Date.now() < deadline)
        await new Promise((resolvePromise) =>
          setTimeout(
            resolvePromise,
            Math.min(IP_POLL_MS, deadline - Date.now()),
          ),
        );
    }
    return undefined;
  }

  private async stopRunChild(
    vmName: string,
    manifest?: Manifest,
  ): Promise<boolean> {
    const nat = this.natChildren.get(vmName);
    if (nat) {
      // The user-mode supervisor follows the actual Tart exit and drains
      // its private forwarder. Never interrupt the durable exit receipt.
      if (!manifest?.userNetSession) nat.child.kill("SIGINT");
      if (!(await settlesWithin(nat.exit, RUN_EXIT_MS))) return false;
      this.natChildren.delete(vmName);
    }
    if (
      manifest &&
      !(await userNetExited(
        manifest,
        this.manifestPath(manifest.identity),
        true,
      ))
    )
      return false;
    const running = this.children.get(vmName);
    if (!running) return true;
    running.child.kill("SIGINT");
    if (await settlesWithin(running.exit, RUN_EXIT_MS)) {
      this.children.delete(vmName);
      return true;
    }
    running.child.kill("SIGKILL");
    if (await settlesWithin(running.exit, RUN_EXIT_MS)) {
      this.children.delete(vmName);
      return true;
    }
    return false;
  }
}

async function settlesWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    promise.then(() => true),
    new Promise<false>((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(false), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return result;
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function ownerKey(identity: TartAllocationIdentity): string {
  return JSON.stringify(tartAllocationOwnerTuple(identity));
}

function verifiedAbsence(manifest: StoredManifest): TartInspection {
  return {
    presence: "absent",
    identity: manifest.identity,
    inventoryCompleteness: "complete",
    ...(manifest.networkCleanupReceipt
      ? { networkCleanupReceipt: manifest.networkCleanupReceipt }
      : {}),
  };
}

function toTombstone(manifest: Manifest): ReleasedTombstone {
  return {
    version: 2,
    identity: manifest.identity,
    highestControlVersion: manifest.highestControlVersion,
    vmName: manifest.vmName,
    home: manifest.home,
    ...(manifest.engineStorage
      ? { engineStorage: manifest.engineStorage }
      : {}),
    phase: "released",
    ...(manifest.checkoutCapture && {
      checkoutCapture: manifest.checkoutCapture,
    }),
    networkPlan: manifest.networkPlan,
    ...(manifest.networkLaunchIntent !== undefined
      ? { networkLaunchIntent: manifest.networkLaunchIntent }
      : {}),
    ...(manifest.networkProcess
      ? { networkProcess: manifest.networkProcess }
      : {}),
    ...(manifest.networkCleanupReceipt
      ? { networkCleanupReceipt: manifest.networkCleanupReceipt }
      : {}),
  };
}

function sameOwner(
  left: TartAllocationIdentity,
  right: TartAllocationIdentity,
): boolean {
  return ownerKey(left) === ownerKey(right);
}

function acceptsFence(
  manifest: StoredManifest,
  identity: TartAllocationIdentity,
): boolean {
  return (
    identity.controlVersion > manifest.highestControlVersion ||
    (identity.controlVersion === manifest.highestControlVersion &&
      identity.operationId === manifest.identity.operationId)
  );
}

function sameActionIdentity(
  left: TartAllocationIdentity,
  right: TartAllocationIdentity,
): boolean {
  return (
    sameOwner(left, right) &&
    left.operationId === right.operationId &&
    left.controlVersion === right.controlVersion
  );
}

function sameResources(
  left: TartResourceSpec,
  right: TartResourceSpec,
): boolean {
  return left.cpus === right.cpus && left.memoryMiB === right.memoryMiB;
}

function sameInstanceIdentity(
  left: TartInstanceIdentity,
  right: TartInstanceIdentity,
): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.macAddress === right.macAddress &&
    left.guestOS === right.guestOS &&
    left.arch === right.arch
  );
}

function sameTemplateRef(
  left: TartLocalTemplateRef,
  right: TartLocalTemplateRef,
): boolean {
  return (
    left.source === right.source &&
    left.name === right.name &&
    left.guestOS === right.guestOS &&
    left.guestArch === right.guestArch &&
    left.configSha256 === right.configSha256
  );
}

function sameTemplateFacts(
  ref: TartLocalTemplateRef,
  identity: Manifest["templateIdentity"],
  actual: TemplateFacts,
): boolean {
  return (
    identity !== undefined &&
    sameTemplateRef(ref, actual.ref) &&
    identity.device === actual.identity.device &&
    identity.inode === actual.identity.inode &&
    identity.macAddress === actual.identity.macAddress
  );
}

function normalizeVmState(
  row: InventoryRow,
): "running" | "stopped" | "suspended" {
  if (row.Running) return "running";
  return row.State === "suspended" ? "suspended" : "stopped";
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

function unknown(
  identity: TartAllocationIdentity,
  reason: string,
): TartInspection {
  return { presence: "unknown", identity, reason };
}

function networkUnknown(
  identity: TartAllocationIdentity,
  reason: string,
  plan?: TartNetworkPlan,
): TartNetworkObservation {
  return {
    backend: "softnet",
    status: "unknown",
    identity,
    ...(plan
      ? { revisionId: plan.revisionId, contractHash: plan.contractHash }
      : {}),
    reason,
    observedAt: new Date().toISOString(),
  };
}

function notStartedReceipt(
  identity: TartAllocationIdentity,
  network: TartNetworkPlan,
  vmName: string,
): TartNetworkCleanupReceipt {
  return {
    backend: "softnet",
    status: "not_started",
    identity,
    revisionId: network.revisionId,
    contractHash: network.contractHash,
    vmName,
    observedAt: new Date().toISOString(),
  };
}

function compileDenyAllNetworkPolicy(): ReturnType<
  typeof compileTartNetworkPolicy
> {
  const allow: string[] = [];
  const block = ["in 0.0.0.0/0", "out 0.0.0.0/0"];
  return { allow, block, policyHash: hashSoftnetPolicy(allow, block) };
}

/** Launches under deny-all Softnet, then publishes the frozen policy after guest rekeying. */
function isolatedExecutionFence(
  adapter: TartNetworkAdapter,
  plan: TartNetworkPlan,
): TartExecutionFence | undefined {
  if (plan.mode !== "isolated_vm" || plan.tartProject) return;
  const policy = compileTartNetworkPolicy(plan);
  const denied = compileDenyAllNetworkPolicy();
  let running: TartNetworkSession | undefined;
  const session = () => {
    if (!running) throw new Error("tart_execution_isolation_missing");
    return running;
  };
  return {
    async launch({ executable, home, env, vmName, diskImages }) {
      if (running) throw new Error("tart_execution_isolation_reused");
      running = await adapter.launch({
        executable,
        home,
        env,
        vmName,
        diskImages,
        policy: denied,
      });
      if (!sameSoftnetPolicy(await running.getPolicy(), denied))
        throw new Error("tart_execution_initial_isolation_unverified");
      return running.child;
    },
    async publish() {
      const active = session();
      await active.setPolicy(policy.allow, policy.block);
      if (!sameSoftnetPolicy(await active.getPolicy(), policy))
        throw new Error("tart_execution_new_policy_unverified");
    },
    async contain() {
      if (!running) return;
      running.child.kill("SIGINT");
      if (await settlesWithin(running.exit, RUN_EXIT_MS)) return;
      running.child.kill("SIGKILL");
      if (!(await settlesWithin(running.exit, RUN_EXIT_MS)))
        throw new Error("tart_execution_containment_unknown");
    },
    isolatedSession: () => ({ session: session(), policy }),
  };
}

async function hashTemplateFile(
  path: string,
  name: (typeof TEMPLATE_BUNDLE_FILES)[number],
): Promise<z.infer<typeof templateFileProofSchema>> {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink())
    throw new Error("tart_template_bundle_file_invalid");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  const after = await lstat(path, { bigint: true });
  if (
    !after.isFile() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs
  )
    throw new Error("tart_template_bundle_file_changed_while_sealing");
  return templateFileProofSchema.parse({
    name,
    device: String(after.dev),
    inode: String(after.ino),
    size: String(after.size),
    mtimeNs: String(after.mtimeNs),
    sha256: digest.digest("hex"),
  });
}

function templateProof(
  record: TemplateRegistryRecord,
): TartRuntimeTemplateProof {
  return {
    templateRef: record.templateRef,
    artifactDigest: record.artifactDigest,
    proofKind: record.proofKind,
    sealedAt: record.sealedAt,
  };
}

function templateArtifactDigest(
  templateRef: TartLocalTemplateRef,
  files: readonly z.infer<typeof templateFileProofSchema>[],
): string {
  const bundleManifest = {
    format: "hitchlet_tart_local_bundle_v1",
    templateRef,
    files: files
      .map(({ name, size, sha256 }) => ({ name, size, sha256 }))
      .sort((left, right) => left.name.localeCompare(right.name)),
  };
  return `sha256:${createHash("sha256").update(canonical(bundleManifest)).digest("hex")}`;
}

function isIPv4(value: string): boolean {
  return (
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) &&
    value.split(".").every((part) => Number(part) <= 255)
  );
}

function validBootstrapPublicKeyFingerprints(
  request: TartGuestBootstrapRequest,
): boolean {
  const actual = sshPublicKeyFingerprint(request.clientPublicKey);
  return (
    actual !== undefined &&
    actual === request.clientPublicKeyFingerprint.replace(/=+$/, "")
  );
}

function matchesBootstrapEvidence(
  receipt: Extract<TartGuestBootstrapReceipt, { status: "applied" }>,
  request: TartGuestBootstrapRequest,
): boolean {
  const evidence = request.networkEvidence;
  return (
    receipt.account === request.account &&
    receipt.clientPublicKeyFingerprint === request.clientPublicKeyFingerprint &&
    receipt.networkEvidenceReference === evidence.reference &&
    receipt.networkEvidenceExpiresAt === evidence.expiresAt &&
    Date.parse(receipt.observedAt) <= Date.parse(evidence.expiresAt) &&
    sshPublicKeyFingerprint(receipt.hostPublicKey) ===
      receipt.hostKeyFingerprint.replace(/=+$/, "")
  );
}

function executionShape(
  network: TartNetworkPlan,
  resources: TartResourceSpec,
): string {
  const {
    grantId: _grant,
    revisionId: _revision,
    contractHash: _senderHash,
    ...policy
  } = network;
  return hash({ policy, resources });
}

function sshPublicKeyFingerprint(publicKey: string): string | undefined {
  const [algorithm, encoded] = publicKey.split(" ");
  if (!algorithm || !encoded) return undefined;
  const blob = Buffer.from(encoded, "base64");
  if (blob.length < 8) return undefined;
  const algorithmLength = blob.readUInt32BE(0);
  if (algorithmLength < 1 || algorithmLength > blob.length - 4)
    return undefined;
  const wireAlgorithm = blob.subarray(4, 4 + algorithmLength).toString("ascii");
  if (wireAlgorithm !== algorithm) return undefined;
  const digest = createHash("sha256")
    .update(blob)
    .digest("base64")
    .replace(/=+$/, "");
  return `SHA256:${digest}`;
}

function commandBudget(
  deadlineMs?: number,
  nativeBudgetMs = SHORT_COMMAND_MS,
): number {
  const actionDeadline = currentCommandDeadlineMs();
  return Math.floor(
    Math.min(
      nativeBudgetMs,
      deadlineMs === undefined
        ? Number.POSITIVE_INFINITY
        : deadlineMs - Date.now(),
      actionDeadline === undefined
        ? Number.POSITIVE_INFINITY
        : actionDeadline - Date.now(),
    ),
  );
}

/** Capture the lexical helper in node -e; its ambient module export changes after stdin resumes. */
export function tartGuestBootstrapProgram(helperSource: string): string {
  return `${helperSource}\n;let __input="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>__input+=c);process.stdin.on("end",()=>{try{const __result=runGuestBootstrap(JSON.parse(__input));process.stdout.write(JSON.stringify(__result)+"\\n")}catch(__error){const __code=__error&&__error.code==="guest_ssh_port_22_in_use"?__error.code:"guest_bootstrap_failed";process.stderr.write(__code+"\\n");process.exitCode=1}});`;
}

export function tartGuestCheckoutProgram(helperSource: string): string {
  return `${helperSource}\n;let __input="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>__input+=c);process.stdin.on("end",()=>{try{const __result=runGuestCheckout(JSON.parse(__input));process.stdout.write(JSON.stringify(__result)+"\\n")}catch(__error){process.stderr.write("guest_checkout_failed\\n");process.exitCode=1}});`;
}
