import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  canonicalJson,
  tartAllocationIdentitySchema,
  tartAllocationOwnerTuple,
  tartCheckoutCaptureResultSchema,
  tartCheckoutImageSchema,
  tartCheckoutRestoreResultSchema,
  tartCheckoutSystemSchema,
  tartRuntimeActionIdentity,
  tartRuntimeActionRequestSchema,
  tartRuntimeActionResponseSchema,
  tartRuntimeActionSchema,
  tartRuntimeCheckoutSchema,
  tartRuntimeFactsRequestSchema,
  tartRuntimeFactsResponseSchema,
  type TartAllocationIdentity,
  type TartCheckoutCaptureResult,
  type TartRuntimeAction,
  type TartRuntimeCheckout,
  type TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import type { FileJournal } from "./journal.js";
import type { TartLocalDriver } from "./drivers/tart.js";
import type {
  TartCheckoutDisks,
  TartRetainedDisks,
} from "./drivers/tart-checkout-disks.js";
import { assertCommandActive } from "./command-exec.js";
import {
  createVmRuntimeOperations,
  createVmRuntimeServer,
  type VmRuntimeServerConfig,
} from "./vm-server.js";

export type TartRuntimeServerConfig = VmRuntimeServerConfig;
type TartActions = Pick<
  TartLocalDriver,
  | "power"
  | "inspect"
  | "reconcile"
  | "bootstrapApply"
  | "destroy"
  | "revokeNetwork"
> &
  Partial<Pick<TartLocalDriver, "projectNetwork" | "captureCheckout">>;

type CaptureAction = Extract<TartRuntimeAction, { kind: "checkout.capture" }>;
type RestoreAction = Extract<TartRuntimeAction, { kind: "checkout.restore" }>;
type Image = z.infer<typeof tartCheckoutImageSchema>;
const retainedFilesSchema = z.strictObject({
  stopPointId: z.uuid(),
  system: tartCheckoutSystemSchema.optional(),
  workspaces: z.array(
    z.strictObject({
      slotId: z.string(),
      volumeId: z.uuid(),
      image: tartCheckoutImageSchema,
    }),
  ),
  state: tartCheckoutImageSchema.optional(),
});
const capturedRecordSchema = z.strictObject({
  action: tartRuntimeActionSchema,
  response: tartCheckoutCaptureResultSchema,
  files: retainedFilesSchema,
});
const openedCheckoutSchema = z.strictObject({
  checkout: tartRuntimeCheckoutSchema,
  capturedBy: tartAllocationIdentitySchema.optional(),
});

export function createTartRuntimeOperations(
  config: Pick<
    VmRuntimeServerConfig,
    "installationId" | "runtimeIdentityId" | "nativeRuntimeNamespaceId"
  >,
  driver: TartActions,
  journal: FileJournal,
  facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
) {
  const checkouts = new TartLocalCheckouts(
    config.nativeRuntimeNamespaceId,
    driver,
    facts,
  );
  return createVmRuntimeOperations(config, journal, {
    actionRequest: tartRuntimeActionRequestSchema,
    actionResponse: tartRuntimeActionResponseSchema,
    factsRequest: tartRuntimeFactsRequestSchema,
    factsResponse: tartRuntimeFactsResponseSchema,
    facts: ({ storagePath }) => facts(storagePath),
    identity: tartRuntimeActionIdentity,
    execute: async (action) => {
      switch (action.kind) {
        case "power":
          return driver.power(action.identity, action.target, action.action);
        case "inspect":
          return driver.inspect(action.identity);
        case "reconcile":
          return action.checkout
            ? checkouts.open(action.request, action.checkout)
            : driver.reconcile(action.request);
        case "checkout.capture":
          return checkouts.capture(action);
        case "checkout.restore":
          return checkouts.restore(action);
        case "bootstrap.apply":
          return driver.bootstrapApply(action.identity, action.request);
        case "network.project":
          if (!driver.projectNetwork) throw Error("guest_project_unavailable");
          return driver.projectNetwork(action.identity, action.request);
        case "network.revoke":
          return driver.revokeNetwork(
            action.identity,
            action.network,
            action.projectDisposition,
          );
        case "destroy":
          return driver.destroy(action.identity, action.projectDisposition);
      }
    },
  });
}

export function createTartRuntimeServer(
  config: TartRuntimeServerConfig,
  driver: TartActions,
  journal: FileJournal,
  facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
) {
  return createVmRuntimeServer(
    config,
    "tart",
    createTartRuntimeOperations(config, driver, journal, facts),
  );
}

/** Stores only local native evidence. The controller owns version allocation, receipt publication and GC. */
class TartLocalCheckouts {
  constructor(
    private readonly namespace: string,
    private readonly driver: TartActions,
    private readonly facts: () => Promise<TartRuntimeFacts>,
  ) {}

  async open(
    request: Extract<TartRuntimeAction, { kind: "reconcile" }>["request"],
    checkout: TartRuntimeCheckout,
    capturedBy?: TartAllocationIdentity,
  ) {
    const { root } = await this.store();
    const owner = digest(tartAllocationOwnerTuple(request.identity));
    const readyPath = join(root, owner + ".ready");
    const saved = await readSealed(readyPath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    const opened =
      saved === undefined ? undefined : openedCheckoutSchema.parse(saved);
    if (
      opened &&
      capturedBy &&
      !isDeepStrictEqual(opened.capturedBy, capturedBy)
    )
      throw new Error("tart_checkout_activation_changed");
    const previous = capturedBy ?? opened?.capturedBy;
    if (
      !previous &&
      (checkout.execution?.mode === "require" || checkout.execution?.checkpoint)
    )
      throw new Error("tart_execution_restore_requires_bound_handoff");
    const ordered = {
      systemVersionId: checkout.systemVersionId,
      ...(checkout.system && { system: checkout.system }),
      workspaces: [...checkout.workspaces].sort((a, b) =>
        a.slotId.localeCompare(b.slotId),
      ),
    };
    const native = await this.sources(root, ordered, previous);
    await writeSealed(join(root, owner + ".open"), ordered);
    const result = await this.driver.reconcile(request, native);
    if (result.presence === "present" && result.state === "running") {
      if (!isDeepStrictEqual(result.identity, request.identity))
        throw new Error("tart_checkout_activation_owner_changed");
      await writeSealed(readyPath, {
        checkout: ordered,
        ...(previous && { capturedBy: previous }),
      });
    }
    return result;
  }

  async capture(action: CaptureAction): Promise<TartCheckoutCaptureResult> {
    if (!this.driver.captureCheckout)
      throw new Error("tart_checkout_capture_unavailable");
    const { root, facts } = await this.store();
    const { identity, plan, checkpointRegistration } = action;
    const key = captureKey(plan.fence);
    const owner = digest(tartAllocationOwnerTuple(identity));
    const { checkout: opened } = openedCheckoutSchema.parse(
      await readSealed(join(root, owner + ".ready")),
    );
    const parents = new Map(
      opened.workspaces.map(({ slotId, versionId }) => [slotId, versionId]),
    );
    const system = plan.targets.some(({ slot }) => slot.kind === "system");
    const slotIds = plan.targets.flatMap(({ slot }) =>
      slot.kind === "workspace" ? [slot.slotId] : [],
    );
    if (
      plan.targets.length === 0 ||
      Number(system) + slotIds.length !== plan.targets.length ||
      new Set(slotIds).size !== slotIds.length ||
      new Set(plan.targets.map(({ replicaId }) => replicaId)).size !==
        plan.targets.length ||
      plan.targets.some(
        ({ slot, parentVersionId }) =>
          parentVersionId !==
          (slot.kind === "system"
            ? opened.systemVersionId
            : parents.get(slot.slotId)),
      ) ||
      (plan.retainExecution &&
        (!plan.checkoutId ||
          !checkpointRegistration ||
          !system ||
          slotIds.length !== parents.size)) ||
      (!plan.retainExecution && checkpointRegistration)
    )
      throw new Error("tart_checkout_capture_plan_mismatch");
    await writeSealed(join(root, key + ".plan"), action);

    const files = await this.driver.captureCheckout(identity, {
      system,
      workspaceSlotIds: slotIds,
      retainExecution: plan.retainExecution,
    });
    if (
      !!files.system !== system ||
      !!files.state !== plan.retainExecution ||
      files.workspaces.length !== slotIds.length ||
      files.workspaces.some(({ slotId }) => !slotIds.includes(slotId))
    )
      throw new Error("tart_checkout_capture_closure_mismatch");
    const closure = [
      ...Object.values(files.system ?? {}),
      ...files.workspaces.map(({ image }) => image),
      ...(files.state ? [files.state] : []),
    ];
    if (new Set(closure.map(({ path }) => dirname(path))).size !== 1)
      throw new Error("tart_checkout_capture_has_multiple_stop_roots");
    const previous = await this.readCapture(root, key).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (previous) {
      if (
        !isDeepStrictEqual(previous.action, action) ||
        !isDeepStrictEqual(previous.files, files)
      )
        throw new Error("tart_checkout_capture_replay_changed");
      await protectedBytes(closure);
      return previous.response;
    }
    const { stopPointId } = files;
    const captured = await Promise.all(
      plan.targets.map(async (target, index) => {
        const images = imagesForSlot(files, target.slot);
        const { logicalBytes, chargedBytes } = await protectedBytes(images);
        const locationRef = this.location(key, index);
        return {
          disk: {
            ...target,
            stopPointId,
            logicalBytes,
            evidenceId: evidenceId([locationRef, stopPointId, images]),
          },
          replica: { replicaId: target.replicaId, locationRef, chargedBytes },
        };
      }),
    );

    const checkpoint =
      files.state && files.system && plan.checkoutId && checkpointRegistration
        ? await this.checkpoint(
            files,
            files.state,
            files.system,
            plan.checkoutId,
            checkpointRegistration,
            key,
            facts,
          )
        : undefined;
    const response = tartCheckoutCaptureResultSchema.parse({
      kind: "checkout.captured",
      identity,
      proof: {
        fence: plan.fence,
        stopPointId,
        disks: captured.map(({ disk }) => disk),
        ...(checkpoint && { nativeCheckpoint: checkpoint.ref }),
      },
      replicas: captured.map(({ replica }) => replica),
      ...(checkpoint && { checkpointStorage: checkpoint.storage }),
    });
    const receipt = { action, response, files };
    await writeSealed(join(root, key + ".capture"), receipt);
    return response;
  }

  async restore(action: RestoreAction) {
    const { root } = await this.store();
    const { request, checkout, previous, next, checkpoint } = action;
    const record = await this.readCapture(root, captureKey(previous));
    if (
      !isDeepStrictEqual(record.response.proof.fence, previous) ||
      !isDeepStrictEqual(record.response.proof.nativeCheckpoint, checkpoint) ||
      checkpoint.scope.kind !== "same_host" ||
      checkpoint.scope.hostId !== this.namespace ||
      previous.leaseId === next.leaseId ||
      previous.allocationId === next.allocationId ||
      !request.bootstrap ||
      (checkout.execution?.checkpoint &&
        !isDeepStrictEqual(checkout.execution.checkpoint, checkpoint)) ||
      (checkout.execution && checkout.execution.mode !== "require")
    )
      throw new Error("tart_execution_checkout_binding_changed");
    const selected = {
      ...checkout,
      execution: { mode: "require" as const, checkpoint },
    };
    // Require the actual retained disk closure. The native driver also verifies
    // the captured host/account and serializes the one-time native activation.
    const result = await this.open(request, selected, record.response.identity);
    if (result.presence !== "present") return result;
    if (
      result.state !== "running" ||
      result.bootstrapReceipt?.status !== "applied" ||
      result.bootstrapReceipt.nonce !== request.bootstrap.nonce
    )
      throw new Error("tart_execution_management_unverified");
    return tartCheckoutRestoreResultSchema.parse({
      kind: "checkout.restored",
      identity: result.identity,
      proof: {
        checkpoint,
        previous,
        next,
        previousAccessRevoked: true,
        writesFenced: true,
        writableBranchId: evidenceId([this.namespace, result.vmName]),
        evidenceId: evidenceId([
          checkpoint.checkpointId,
          next,
          result.bootstrapReceipt,
        ]),
      },
    });
  }

  private async checkpoint(
    files: TartRetainedDisks,
    state: Image,
    system: NonNullable<TartRetainedDisks["system"]>,
    checkoutId: string,
    registration: NonNullable<CaptureAction["checkpointRegistration"]>,
    key: string,
    facts: TartRuntimeFacts,
  ) {
    const { chargedBytes } = await protectedBytes([state]);
    const conf = z
      .object({
        os: z.literal("darwin"),
        arch: z.literal("arm64"),
        macAddress: z.string().regex(/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/i),
      })
      .parse(JSON.parse(await readFile(system["config.json"].path, "utf8")));
    const checkpointId = evidenceId([key, files.stopPointId, state.digest]);
    return {
      ref: {
        ...registration,
        checkoutId,
        checkpointId,
        stopPointId: files.stopPointId,
        scope: { kind: "same_host", hostId: this.namespace },
        nativeIdentityId: evidenceId([
          this.namespace,
          conf.macAddress.toLowerCase(),
        ]),
        compatibilityId: evidenceId([
          facts.tartVersion,
          facts.hostOS,
          facts.hostArch,
          system["config.json"].digest,
          files.workspaces.map(({ slotId, volumeId, image }) => [
            slotId,
            volumeId,
            image.bytes,
          ]),
        ]),
      },
      storage: {
        replicaId: checkpointId,
        locationRef: this.location(key, files.workspaces.length + 1),
        chargedBytes,
      },
    };
  }

  private async sources(
    root: string,
    checkout: TartRuntimeCheckout,
    capturedBy?: TartAllocationIdentity,
  ): Promise<TartCheckoutDisks> {
    const system =
      checkout.system?.kind === "sealed"
        ? checkout.system.files
        : checkout.system
          ? (await this.replica(root, checkout.system, "system")).files.system
          : undefined;
    const workspaces = await Promise.all(
      checkout.workspaces.map(async ({ slotId, source }) => {
        if (source.kind === "sealed")
          return { slotId, volumeId: source.volumeId, image: source.image };
        const { files, slot } = await this.replica(root, source, "workspace");
        const stored =
          slot.kind === "workspace" &&
          files.workspaces.find((disk) => disk.slotId === slot.slotId);
        if (!stored) throw new Error("tart_checkout_replica_slot_unavailable");
        return { ...stored, slotId };
      }),
    );
    return {
      ...(system && { system }),
      workspaces,
      ...(capturedBy && { execution: { mode: "require", capturedBy } }),
    };
  }

  private async replica(
    root: string,
    ref: { replicaId: string; locationRef: string },
    kind: "system" | "workspace",
  ) {
    const [, namespace, key, selector] = ref.locationRef.split(":");
    if (namespace !== this.namespace || !key || !selector)
      throw new Error("tart_checkout_replica_host_changed");
    const capture = await this.readCapture(root, key);
    const receipt = capture.response.replicas[Number(selector)];
    const proof = capture.response.proof.disks[Number(selector)];
    if (
      receipt?.replicaId !== ref.replicaId ||
      receipt.locationRef !== ref.locationRef ||
      proof?.replicaId !== ref.replicaId ||
      proof.slot.kind !== kind
    )
      throw new Error("tart_checkout_replica_binding_changed");
    return { files: capture.files, slot: proof.slot };
  }

  private async readCapture(root: string, key: string) {
    const entry = capturedRecordSchema.parse(
      await readSealed(join(root, key + ".capture")),
    );
    if (
      entry.action.kind !== "checkout.capture" ||
      captureKey(entry.action.plan.fence) !== key ||
      entry.files.stopPointId !== entry.response.proof.stopPointId
    )
      throw new Error("tart_checkout_capture_registry_changed");
    return entry;
  }

  private location(key: string, index: number): string {
    return "tart-local:" + this.namespace + ":" + key + ":" + index;
  }

  private async store(): Promise<{ root: string; facts: TartRuntimeFacts }> {
    const facts = await this.facts();
    const vmRoot = facts.storageRoot;
    if (
      facts.nativeRuntimeNamespaceId !== this.namespace ||
      !vmRoot ||
      !isAbsolute(vmRoot) ||
      basename(vmRoot) !== "vms"
    )
      throw new Error("tart_checkout_runtime_storage_unverified");
    const home = dirname(vmRoot);
    await privateDirectory(home);
    const root = join(home, ".hitchlet-checkout-runtime");
    await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await privateDirectory(root);
    return { root, facts };
  }
}

function imagesForSlot(
  files: TartRetainedDisks,
  slot: CaptureAction["plan"]["targets"][number]["slot"],
): readonly Image[] {
  if (slot.kind === "system" && files.system)
    return Object.values(files.system);
  if (slot.kind === "workspace") {
    const disk = files.workspaces.find(({ slotId }) => slotId === slot.slotId);
    if (disk) return [disk.image];
  }
  throw new Error("tart_checkout_capture_slot_unavailable");
}

/** The stopped driver publishes immutable APFS clones outside the writable VM.
 * Measure what APFS reports for the protected files, including shared blocks. */
async function protectedBytes(
  images: readonly Image[],
): Promise<{ logicalBytes: number; chargedBytes: number }> {
  let logical = 0n;
  let charged = 0n;
  for (const image of images) {
    const directory = dirname(image.path);
    await privateDirectory(directory);
    if (basename(dirname(directory)) !== ".hitchlet-tart-captures")
      throw new Error("tart_checkout_replica_outside_capture");
    const facts = await lstat(image.path, { bigint: true });
    if (
      !facts.isFile() ||
      facts.uid !== BigInt(process.getuid?.() ?? -1) ||
      facts.nlink !== 1n ||
      (facts.mode & 0o222n) !== 0n ||
      facts.size !== BigInt(image.bytes) ||
      facts.blocks < 0n
    )
      throw new Error("tart_checkout_replica_not_sealed");
    logical += facts.size;
    charged += facts.blocks * 512n;
  }
  if (
    logical > BigInt(Number.MAX_SAFE_INTEGER) ||
    charged > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new Error("tart_checkout_replica_size_overflow");
  return { logicalBytes: Number(logical), chargedBytes: Number(charged) };
}

async function privateDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw new Error("tart_checkout_registry_directory_unverified");
}

async function readSealed(path: string): Promise<unknown> {
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o222) !== 0 ||
    stat.size > 1024 * 1024
  )
    throw new Error("tart_checkout_registry_entry_unverified");
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

/** Publish an immutable record without replacing another operation's evidence. */
async function writeSealed(path: string, value: unknown): Promise<void> {
  assertCommandActive();
  const pending = join(dirname(path), ".checkout-" + randomUUID());
  await writeFile(pending, canonicalJson(value), {
    flag: "wx",
    mode: 0o400,
    flush: true,
  });
  try {
    await link(pending, path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      if (!isDeepStrictEqual(await readSealed(path), value))
        throw new Error("tart_checkout_registry_binding_changed");
    });
  } finally {
    await unlink(pending);
  }
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function captureKey(fence: CaptureAction["plan"]["fence"]): string {
  return digest([fence.allocationId, fence.generation, fence.controlVersion]);
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function evidenceId(value: unknown): string {
  const hash = digest(value);
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    "8" + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}
