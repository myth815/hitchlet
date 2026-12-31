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
  matchesVmAllocationObservation,
  tartAllocationOwnerTuple,
  tartCheckoutCaptureResultSchema,
  tartCheckoutImageSchema,
  tartCheckoutSystemSchema,
  tartRuntimeActionIdentity,
  tartRuntimeActionRequestSchema,
  tartRuntimeActionResponseSchema,
  tartRuntimeActionSchema,
  tartRuntimeCheckoutSchema,
  tartRuntimeFactsRequestSchema,
  tartRuntimeFactsResponseSchema,
  type TartCheckoutCaptureResult,
  type TartCheckoutReleaseResult,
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
type ReleaseAction = Extract<TartRuntimeAction, { kind: "checkout.release" }>;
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
        case "checkout.release":
          return checkouts.release(action);
        case "checkout.restore":
          return {
            presence: "unknown" as const,
            identity: action.request.identity,
            reason: "tart_execution_checkpoint_quota_unverified",
          };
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
  ) {
    // Only the native isolation primitive is available until checkpoint storage
    // has a verified quota reservation. Prefer keeps the same cold disk set.
    if (checkout.execution?.mode === "require")
      return {
        presence: "unknown" as const,
        identity: request.identity,
        reason: "tart_execution_checkpoint_quota_unverified",
      };
    const root = await this.store();
    const owner = digest(tartAllocationOwnerTuple(request.identity));
    const ordered = {
      systemVersionId: checkout.systemVersionId,
      ...(checkout.system && { system: checkout.system }),
      workspaces: [...checkout.workspaces].sort((a, b) =>
        a.slotId.localeCompare(b.slotId),
      ),
    };
    const native = await this.sources(root, ordered);
    await writeSealed(join(root, owner + ".open"), ordered);
    const result = await this.driver.reconcile(request, native);
    if (result.presence === "present" && result.state === "running") {
      if (!isDeepStrictEqual(result.identity, request.identity))
        throw new Error("tart_checkout_activation_owner_changed");
      await writeSealed(join(root, owner + ".ready"), { checkout: ordered });
    }
    return result;
  }

  async capture(action: CaptureAction): Promise<TartCheckoutCaptureResult> {
    if (!this.driver.captureCheckout)
      throw new Error("tart_checkout_capture_unavailable");
    const root = await this.store();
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
        (!plan.checkoutId || !system || slotIds.length !== parents.size)) ||
      (!plan.retainExecution && checkpointRegistration)
    )
      throw new Error("tart_checkout_capture_plan_mismatch");
    const frozen = await this.frozenCapture(root, key, action);
    const previous = await this.readCapture(root, key).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (previous) {
      if (!isDeepStrictEqual(previous.action, frozen))
        throw new Error("tart_checkout_capture_replay_changed");
      await protectedBytes(captureImages(previous.files));
    }

    const files = await this.driver.captureCheckout(
      identity,
      { system, workspaceSlotIds: slotIds, retainExecution: false },
      frozen.identity,
    );
    if (
      !!files.system !== system ||
      files.state !== undefined ||
      files.workspaces.length !== slotIds.length ||
      files.workspaces.some(({ slotId }) => !slotIds.includes(slotId))
    )
      throw new Error("tart_checkout_capture_closure_mismatch");
    const closure = captureImages(files);
    if (new Set(closure.map(({ path }) => dirname(path))).size !== 1)
      throw new Error("tart_checkout_capture_has_multiple_stop_roots");
    if (previous) {
      if (!isDeepStrictEqual(previous.files, files))
        throw new Error("tart_checkout_capture_replay_changed");
      return { ...previous.response, identity };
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

    const response = tartCheckoutCaptureResultSchema.parse({
      kind: "checkout.captured",
      identity: frozen.identity,
      proof: {
        fence: plan.fence,
        stopPointId,
        disks: captured.map(({ disk }) => disk),
      },
      replicas: captured.map(({ replica }) => replica),
      ...(plan.retainExecution && {
        executionUnavailable: "checkpoint_unverified",
      }),
    });
    const receipt = { action: frozen, response, files };
    await writeSealed(join(root, key + ".capture"), receipt);
    return { ...response, identity };
  }

  private async frozenCapture(
    root: string,
    key: string,
    action: CaptureAction,
  ): Promise<CaptureAction> {
    const path = join(root, key + ".plan");
    const saved = await readSealed(path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (saved === undefined) {
      if (action.plan.fence.controlVersion !== action.identity.controlVersion)
        throw new Error("tart_checkout_original_save_unverified");
      await writeSealed(path, action);
      return action;
    }
    const frozen = tartRuntimeActionSchema.parse(saved);
    if (
      frozen.kind !== "checkout.capture" ||
      !isDeepStrictEqual(frozen.plan, action.plan) ||
      !isDeepStrictEqual(
        frozen.checkpointRegistration,
        action.checkpointRegistration,
      ) ||
      !isDeepStrictEqual(
        tartAllocationOwnerTuple(frozen.identity),
        tartAllocationOwnerTuple(action.identity),
      ) ||
      frozen.identity.controlVersion !== action.plan.fence.controlVersion ||
      (frozen.identity.controlVersion === action.identity.controlVersion &&
        !isDeepStrictEqual(frozen.identity, action.identity))
    )
      throw new Error("tart_checkout_original_save_unverified");
    return frozen;
  }

  private async sources(
    root: string,
    checkout: TartRuntimeCheckout,
  ): Promise<TartCheckoutDisks> {
    const system =
      checkout.system?.kind === "sealed"
        ? checkout.system.files
        : checkout.system
          ? (await this.replica(root, checkout.system, "system")).files.system
          : undefined;
    const workspaces = await Promise.all(
      checkout.workspaces.map(async ({ slotId, source }) => {
        if (source.kind === "blank")
          return { slotId, blankBytes: source.bytes };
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
    };
  }

  private async replica(
    root: string,
    ref: { replicaId: string; locationRef: string },
    kind: "system" | "workspace",
  ) {
    const { capture, slot, releasePath } = await this.findReplica(root, ref);
    if (slot.kind !== kind || (await readIfSealed(releasePath)) !== undefined)
      throw new Error("tart_checkout_replica_unavailable");
    return { files: capture.files, slot };
  }

  private async findReplica(root: string, ref: ReleaseAction["replica"]) {
    const [, namespace, key, selector] = ref.locationRef.split(":");
    if (namespace !== this.namespace || !key || !selector)
      throw new Error("tart_checkout_replica_host_changed");
    const capture = await this.readCapture(root, key);
    const receipt = capture.response.replicas[Number(selector)];
    const proof = capture.response.proof.disks[Number(selector)];
    if (
      receipt?.replicaId !== ref.replicaId ||
      receipt.locationRef !== ref.locationRef ||
      proof?.replicaId !== ref.replicaId
    )
      throw new Error("tart_checkout_replica_binding_changed");
    return {
      capture,
      receipt,
      slot: proof.slot,
      releasePath: join(root, key + "." + selector + ".release"),
    };
  }

  async release(action: ReleaseAction): Promise<TartCheckoutReleaseResult> {
    const { identity, operationId, replica } = action;
    const root = await this.store();
    const { capture, receipt, slot, releasePath } = await this.findReplica(
      root,
      replica,
    );
    if (
      !matchesVmAllocationObservation(capture.response.identity, identity) ||
      capture.files.state ||
      capture.response.proof.nativeCheckpoint
    )
      throw new Error("tart_checkout_replica_release_authority_mismatch");
    const retired = await this.driver.inspect(identity);
    if (
      retired.presence !== "absent" ||
      !matchesVmAllocationObservation(retired.identity, identity)
    )
      throw new Error("tart_checkout_replica_retirement_unverified");

    const images = imagesForSlot(capture.files, slot);
    const intent = { operationId, replica };
    const previous = await readIfSealed(releasePath);
    if (previous === undefined) {
      await protectedBytes(images);
      await writeSealed(releasePath, intent);
    } else if (!isDeepStrictEqual(previous, intent)) {
      throw new Error("tart_checkout_replica_release_operation_changed");
    }
    for (const image of images) {
      assertCommandActive();
      await privateDirectory(dirname(image.path));
      const present = await protectedBytes([image]).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        },
      );
      if (present) await unlink(image.path);
    }
    const directory = await open(dirname(images[0]!.path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return {
      kind: "checkout.released",
      identity,
      operationId,
      replica: receipt,
      presence: "absent",
    };
  }

  private async readCapture(root: string, key: string) {
    const entry = capturedRecordSchema.parse(
      await readSealed(join(root, key + ".capture")),
    );
    if (
      entry.action.kind !== "checkout.capture" ||
      captureKey(entry.action.plan.fence) !== key ||
      !isDeepStrictEqual(entry.response.identity, entry.action.identity) ||
      !isDeepStrictEqual(entry.response.proof.fence, entry.action.plan.fence) ||
      entry.files.stopPointId !== entry.response.proof.stopPointId
    )
      throw new Error("tart_checkout_capture_registry_changed");
    return entry;
  }

  private location(key: string, index: number): string {
    return "tart-local:" + this.namespace + ":" + key + ":" + index;
  }

  private async store(): Promise<string> {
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
    return root;
  }
}

function captureImages(files: TartRetainedDisks): readonly Image[] {
  return [
    ...Object.values(files.system ?? {}),
    ...files.workspaces.map(({ image }) => image),
    ...(files.state ? [files.state] : []),
  ];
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

async function readIfSealed(path: string): Promise<unknown | undefined> {
  return readSealed(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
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
