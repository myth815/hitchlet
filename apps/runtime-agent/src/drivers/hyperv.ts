import type { EngineStorageBacking } from "@hitchlet/contracts/admin";
import { requireEngineStorageCapacity } from "../engine-storage.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, statfs } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  hyperVInteractiveRequestSchema,
  hyperVInteractiveReceiptSchema,
  hyperVGuestInteractiveReceiptSchema,
  type HyperVInteractiveReceipt,
  hyperVConsoleRequestSchema,
  hyperVConsoleResultSchema,
  type HyperVConsoleResult,
  type HyperVConsoleRequest,
  vmAllocationIdentitySchema,
  vmAllocationOwnerTuple,
  type VmAllocationIdentity,
  hyperVAbsolutePathSchema,
  hyperVRequestSchema,
  hyperVReturnFenceMatches,
  hyperVCheckoutReplicaReleaseSchema,
  type HyperVCheckoutReplicaReleaseProof,
  hyperVWorkspaceSeedRequestSchema,
  hyperVWorkspaceSeedSchema,
  hyperVNativeVmSchema,
  hyperVNativeFactsSchema,
  type HyperVRequest,
  type HyperVRuntimeFacts,
  type HyperVWorkspaceSeed,
  type HyperVNativeVm,
  type HyperVInspection,
  hyperVGuestBootstrapRequestSchema,
  hyperVGuestBootstrapReceiptSchema,
  hyperVGuestBootstrapObservationSchema,
  type HyperVGuestBootstrapRequest,
  type HyperVGuestBootstrapReceipt,
  type CapturePlan,
  type CheckoutOperationFence,
  type ExecutionRestoreFenceProof,
  type NativeCheckpointRef,
  type StoppedCheckoutProof,
  type VmRetainedContentSelection,
} from "@hitchlet/contracts/internal";
import { canonical } from "../canonical.js";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import {
  currentCommandDeadlineMs,
  currentCommandSignal,
  withCommandDeadline,
} from "../command-exec.js";
import {
  startHyperVInspectionProcess,
  type HyperVInspectionProcess,
} from "./hyperv-inspection-process.js";
import {
  windowsStandbyPreparedSchema,
  type HyperVStandbyGuest,
} from "./hyperv-standby-guest.js";
import { measureHyperV } from "./hyperv-timings.js";
import { HyperVProvisionInspection } from "./hyperv-provision-inspection.js";
import {
  type HyperVStandbyLock,
  withHyperVStandbyLock,
} from "./hyperv-standby-lock.js";
import { verifyCheckoutReadReplica } from "./hyperv-checkout-replica.js";
import { windowsPowerShell } from "../windows-powershell.js";
import {
  hyperVCheckoutSchema,
  hyperVRetentionSchema,
  hyperVRestorePolicySchema,
  hyperVStagedCheckoutSchema,
  hyperVStorageAcceptanceSchema,
  checkoutFenceMatches,
  type HyperVCheckout,
  type HyperVCheckoutReceiver,
  type HyperVRetention,
  type HyperVStagedCheckout,
} from "./hyperv-checkout.js";

import {
  hyperVPublicKeyFingerprint,
  type HyperVGuestBootstrapPort,
} from "./hyperv-guest.js";

const sha = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");
const nativeReadBudgetMs = 15_000;
const absolutePath = hyperVAbsolutePathSchema;
const vmSchema = hyperVNativeVmSchema;
const specSchema = hyperVRequestSchema.omit({ identity: true });
type Spec = z.infer<typeof specSchema>;
export { hyperVRequestSchema };
export type { HyperVRequest, HyperVNativeVm, HyperVInspection };
const observationSchema = z
  .object({
    presence: z.enum(["present", "absent", "unknown"]),
    inventoryComplete: z.boolean(),
    directoryPresent: z.boolean(),
    vm: vmSchema.optional(),
    reason: z.string().optional(),
  })
  .strict();
type Observation = z.infer<typeof observationSchema>;
function parseNativeObservation(value: unknown): Observation {
  const observation = observationSchema.parse(value);
  return observation.inventoryComplete
    ? observation
    : {
        presence: "unknown",
        inventoryComplete: false,
        directoryPresent: observation.directoryPresent,
        reason: observation.reason ?? "native_inventory_incomplete",
      };
}

const manifestSchema = z
  .object({
    version: z.literal(1),
    identity: vmAllocationIdentitySchema,
    highestControlVersion: z.number().int().positive(),
    phase: z.enum(["importing", "owned", "deleting", "released"]),
    standby: z
      .object({
        key: z.string().regex(/^[a-f0-9]{64}$/),
        mode: z.enum(["running", "saved"]),
        hostKeyFingerprint: z
          .string()
          .regex(/^SHA256:[A-Za-z0-9+/]{43}$/)
          .optional(),
      })
      .strict()
      .optional(),
    spec: specSchema,
    specHash: z.string().regex(/^[a-f0-9]{64}$/),
    checkout: hyperVCheckoutSchema.optional(),
    retention: z
      .object({
        request: hyperVRetentionSchema,
        staged: hyperVStagedCheckoutSchema.optional(),
        accepted: z.literal(true).optional(),
        releases: z
          .array(
            z
              .object({
                replicaId: z.uuid(),
                operationId: z.uuid(),
                fileIdentity: z.string().min(1).max(200),
                evidenceId: z.uuid(),
                verifiedAtMs: z.number().int().nonnegative().optional(),
              })
              .strict(),
          )
          .max(64)
          .optional(),
        claimedBy: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      })
      .strict()
      .optional(),
    checkoutOrigin: z
      .object({
        directoryKey: z.string().regex(/^[a-f0-9]{64}$/),
        ownerSpecHash: z.string().regex(/^[a-f0-9]{64}$/),
        requestHash: z.string().regex(/^[a-f0-9]{64}$/),
        operationId: z.uuid(),
        active: z.boolean(),
      })
      .strict()
      .optional(),
    vmId: z.string().uuid().nullable(),
    consoleCommands: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            hash: z.string(),
            state: z.enum(["unknown", "completed"]),
          })
          .strict(),
      )
      .max(4096)
      .optional(),
    interactive: z
      .object({
        nonce: z.string().uuid(),
        passwordHash: z.string().regex(/^[a-f0-9]{64}$/),
        state: z.enum(["attempted", "applied", "unknown"]),
      })
      .strict()
      .optional(),
    bootstrapRequest: hyperVGuestBootstrapRequestSchema.optional(),
    bootstrapReceipt: hyperVGuestBootstrapReceiptSchema.optional(),
    bootstrapState: z.enum(["pending", "unknown", "applied"]).optional(),
  })
  .strict();
type Manifest = z.infer<typeof manifestSchema>;

type CheckoutReplicaFiles = Readonly<{
  staging: HyperVRetention["staging"];
  operationId: string;
  replicaId: string;
  file: HyperVStagedCheckout["disks"][number];
}>;

function allocationSpecHash(spec: Spec, checkout?: HyperVCheckout) {
  return sha(checkout ? { spec, checkout } : spec);
}

export type HyperVNativeCommand = Readonly<{
  action:
    | "console"
    | "facts"
    | "prepare"
    | "inspect"
    | "import"
    | "configure"
    | "start"
    | "shutdown"
    | "retain-checkout"
    | "resume-checkout"
    | "mount-checkout"
    | "checkout-seed"
    | "connect-checkout"
    | "standby"
    | "stop"
    | "remove";
  directory: string;
  owner: string;
  specHash: string;
  vmId: string | null;
  verifyOwnedAbsence?: true;
  orphanedFilesOnly?: true;
  readGuestIdentity?: true;
  windowsFirstBoot?: true;
  saveStandby?: true;
  console?: HyperVConsoleRequest["action"];
  toolCache: string;
  projectRuntime?: string;
  projectGuestReady?: true;
  projectDisposition?: "save" | "discard";
  spec?: Spec;
  checkout?: HyperVCheckout;
  retention?: HyperVRetention;
  checkoutStorageAccepted?: true;
  checkoutCustody?: string;
  checkoutHostPublicKey?: string;
  checkoutResume?: Readonly<{
    phase: "verify" | "start" | "activate";
    allocationKey: string;
    operationId: string;
    compatibility: string;
    disks: readonly Readonly<{ slotId: string; digest: string }>[];
  }>;
  workspaceAccount?: string;
  workspaceCredentialFile?: string;
  checkoutNetworkAuthorized?: true;
  workspaceSeed?: z.infer<typeof hyperVWorkspaceSeedRequestSchema>;
  readSwitchInventory?: true;
}>;
export type HyperVCheckoutSourceQuery = Readonly<{
  action: "checkout-source";
  checkoutSource: Readonly<{ configPath: string; diskPath: string }>;
}>;
export type HyperVNativeRunner = (
  request: HyperVNativeCommand,
  timeoutMs: number,
) => Promise<unknown>;
export type HyperVProvisionAttempt = Readonly<{
  id: string;
  controllerEpoch: number;
  signal?: AbortSignal | undefined;
}>;

type HyperVCheckoutAccess = Readonly<{
  // Verifies the old lease's revocation and fences the target's access path
  // until rekey returns authenticated guest evidence for that lease.
  fence(
    previous: VmAllocationIdentity,
    next: VmAllocationIdentity,
    vmId: string,
  ): Promise<ExecutionRestoreFenceProof>;
  rekey(
    request: HyperVRequest,
    vmId: string,
  ): Promise<
    Readonly<{
      request: HyperVGuestBootstrapRequest;
      receipt: HyperVGuestBootstrapReceipt;
    }>
  >;
}>;

export type HyperVPrepareCheckoutAccess = (
  input: Readonly<{
    request: HyperVRequest;
    vmId: string;
    workingSystem: string;
    linuxHostPublicKey?: string;
  }>,
) => Promise<void>;
type HyperVCheckoutRestoreResult =
  | { mode: "disk"; reason: string }
  | { mode: "execution"; inspection: HyperVInspection };

function inspectionScope(
  identity: VmAllocationIdentity,
  attempt: HyperVProvisionAttempt,
): string {
  return canonical([identity, attempt.controllerEpoch, attempt.id]);
}
function allocationKey(identity: VmAllocationIdentity): string {
  return sha(vmAllocationOwnerTuple(identity));
}

/** The local credential belongs to the owned work tree, never to its template or manifest. */
export function windowsAllocationCredential(
  workRoot: string,
  identity: VmAllocationIdentity,
): string {
  return win32.join(workRoot, allocationKey(identity), ".hitchlet-guest.xml");
}

/** Native lifecycle kernel only: not registered as a rentable ExecutionPort. */
export class HyperVLocalDriver {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly run: HyperVNativeRunner;
  private readonly workRoot: string;
  private readonly provisionInspection?: HyperVProvisionInspection;
  constructor(
    private readonly options: {
      manifestDirectory: string;
      workRoot: string;
      storageAt?: (path: string) => Promise<EngineStorageBacking | undefined>;
      requireStorageCapacity?: typeof requireEngineStorageCapacity;
      verifyTemplate?: (template: Spec["template"]) => Promise<void>;
      cachedToolDisks?: () => Promise<string[]>;
      verifyToolDisk?: (digest: string) => Promise<void>;
      run?: HyperVNativeRunner;
      startInspectionProcess?: () => HyperVInspectionProcess;
      guestBootstrap?: HyperVGuestBootstrapPort;
      workspaceCredentialFile?: string;
      windowsFirstBoot?: boolean;
      windowsStandby?: boolean;
      standbyGuest?: HyperVStandbyGuest;
      shutdownSignal?: AbortSignal;
      standbyLock?: HyperVStandbyLock;
      guestInteractive?: import("./hyperv-interactive.js").HyperVGuestInteractivePort;
    },
  ) {
    this.workRoot = win32.normalize(absolutePath.parse(options.workRoot));
    if (this.workRoot === win32.parse(this.workRoot).root)
      throw Error("Hyper-V work root must be a dedicated directory");
    this.run =
      options.run ??
      ((request, timeout) =>
        runHyperVNative(request, timeout, options.shutdownSignal));
    if (
      options.startInspectionProcess ||
      (!options.run && process.platform === "win32")
    )
      this.provisionInspection = new HyperVProvisionInspection(
        options.startInspectionProcess ?? startHyperVInspectionProcess,
      );
  }
  closeProvisionInspections(): void {
    this.provisionInspection?.closeAll();
    this.options.standbyGuest?.close();
  }
  async facts(storagePath?: string) {
    const value = await this.command({
      action: "facts",
      toolCache: this.toolCache,
      directory: this.workRoot,
      owner: "",
      specHash: "",
      vmId: null,
      ...(storagePath ? { readSwitchInventory: true } : {}),
    });
    const { readOnlyToolShare, ...native } =
      hyperVNativeFactsSchema.parse(value);
    let toolDiskCache: HyperVRuntimeFacts["toolDiskCache"];
    if (this.options.cachedToolDisks) {
      try {
        toolDiskCache = {
          digests: await this.options.cachedToolDisks(),
          readOnlyShare:
            readOnlyToolShare === true &&
            this.options.guestBootstrap !== undefined,
        };
      } catch {
        // An inaccessible tool cache withdraws tool placements. Native VM facts remain available for ordinary leases and cleanup.
        toolDiskCache = { digests: [], readOnlyShare: false };
      }
    }
    const storageLocation = storagePath
      ? await this.options.storageAt?.(storagePath)
      : undefined;
    let storageAvailableMiB: number | undefined;
    if (storageLocation) {
      try {
        const disk = await statfs(storageLocation.path, { bigint: true });
        const available = Number((disk.bavail * disk.bsize) / 1048576n);
        if (Number.isSafeInteger(available) && available >= 0)
          storageAvailableMiB = available;
      } catch {
        // Storage identity is still useful for recovery when capacity cannot be sampled.
      }
    }
    return {
      ...native,
      storageRoot: this.workRoot,
      ...(storageLocation ? { storageLocation } : {}),
      ...(storageAvailableMiB !== undefined ? { storageAvailableMiB } : {}),
      ...(toolDiskCache ? { toolDiskCache } : {}),
    };
  }
  reconcile(
    input: unknown,
    attempt?: HyperVProvisionAttempt,
  ): Promise<HyperVInspection> {
    return this.reconcileAllocation(input, undefined, attempt);
  }

  /** Seeds are immutable host-local parents on an authorized storage backing. */
  async prepareCheckoutWorkspaceSeed(
    input: unknown,
    raw: unknown,
  ): Promise<HyperVWorkspaceSeed> {
    const identity = vmAllocationIdentitySchema.parse(input);
    const request = hyperVWorkspaceSeedRequestSchema.parse(raw);
    await this.assertStorage(request.storage);
    const seed = hyperVWorkspaceSeedSchema.parse(
      await this.command({
        ...this.native(identity, null, "checkout-seed"),
        workspaceSeed: request,
      }),
    );
    const expectedPath = win32.join(
      request.storage.path,
      ".hitchlet-checkout-seeds",
      request.guestOs,
      String(request.logicalBytes),
      "disk.vhdx",
    );
    if (
      seed.guestOs !== request.guestOs ||
      seed.logicalBytes !== request.logicalBytes ||
      win32.normalize(seed.layer.path).toLowerCase() !==
        expectedPath.toLowerCase()
    )
      throw Error("Hyper-V blank Workspace seed binding changed");
    await this.assertStorage(request.storage);
    return seed;
  }

  /** Called by the authenticated runtime composition with Storage's resolved layers. */
  reconcileCheckout(
    input: unknown,
    volumes: unknown,
    attempt?: HyperVProvisionAttempt,
    prepareAccess?: HyperVPrepareCheckoutAccess,
  ) {
    const checkout = hyperVCheckoutSchema.parse(volumes);
    if (
      checkout.system.source === "version" &&
      (!prepareAccess ||
        (hyperVRequestSchema.parse(input).template.guestOs === "windows" &&
          !this.options.guestBootstrap?.rekey))
    )
      throw Error("Hyper-V checkout system reauthorization is unavailable");
    return this.reconcileAllocation(input, checkout, attempt, prepareAccess);
  }

  private reconcileAllocation(
    input: unknown,
    checkout: HyperVCheckout | undefined,
    attempt: HyperVProvisionAttempt | undefined,
    prepareAccess?: HyperVPrepareCheckoutAccess,
  ): Promise<HyperVInspection> {
    const request = hyperVRequestSchema.parse(input);
    return this.lock(request.identity, () =>
      this.finishUnusableInspection(
        request.identity,
        attempt,
        this.reconcileOwned(request, attempt, checkout, prepareAccess),
        (result) =>
          result.presence === "present" && result.vm?.state === "running",
      ),
    );
  }

  /** Keeps both originals and partial staging on a failed or uncertain return. */
  stageCheckout(
    input: unknown,
    selection: unknown,
  ): Promise<HyperVStagedCheckout> {
    const identity = vmAllocationIdentitySchema.parse(input);
    const request = hyperVRetentionSchema.parse(selection);
    return this.lock(identity, async () => {
      const m = await this.load(identity);
      if (!m?.checkout || !m.vmId)
        throw Error("Hyper-V checkout allocation unavailable");
      this.fence(m, identity, true);
      const slots = [m.checkout.system, ...m.checkout.workspaces];
      if (
        request.slotIds.some((id) => !slots.some((slot) => slot.slotId === id))
      )
        throw Error("Hyper-V retention contains an unallocated slot");
      if (m.retention && canonical(m.retention.request) !== canonical(request))
        throw Error("Hyper-V checkout return changed");
      if (m.retention?.releases?.length)
        throw Error("Hyper-V checkout is being released by Storage");
      if (m.retention?.staged) {
        if (identity.controlVersion > m.highestControlVersion) {
          m.identity = identity;
          m.highestControlVersion = identity.controlVersion;
          await this.store(m);
        }
        return m.retention.staged;
      }
      if (m.phase !== "owned")
        throw Error("Hyper-V checkout allocation unavailable");
      if (m.spec.engineStorage) await this.assertStorage(m.spec.engineStorage);
      await this.assertStorage(request.staging);
      this.provisionInspection?.close(this.owner(identity));
      m.retention ??= { request };
      m.identity = identity;
      m.highestControlVersion = identity.controlVersion;
      await this.store(m);
      const staged = hyperVStagedCheckoutSchema.parse(
        await this.command({
          ...this.native(identity, m, "retain-checkout"),
          retention: request,
        }),
      );
      const directory = win32.join(
        request.staging.path,
        ".hitchlet-checkout-handoffs",
        request.operationId,
      );
      if (
        staged.operationId !== request.operationId ||
        staged.vmId !== m.vmId.toLowerCase() ||
        canonical(staged.disks.map((disk) => disk.slotId).sort()) !==
          canonical(request.slotIds) ||
        staged.disks.some((disk) => {
          const workspaceSlot = m.checkout?.workspaces.find(
            (slot) => slot.slotId === disk.slotId,
          );
          const slot =
            disk.slotId === m.checkout?.system.slotId
              ? m.checkout.system
              : workspaceSlot;
          const head = slot?.layers.at(-1);
          const workspace = workspaceSlot
            ? {
                diskId: workspaceSlot.diskId,
                partitionId: workspaceSlot.partitionId,
              }
            : undefined;
          return (
            !slot ||
            !head ||
            disk.parentDigest !== head.digest ||
            disk.parentDataWriteGuid !== head.dataWriteGuid ||
            canonical(disk.parentLayers) !== canonical(slot.layers) ||
            canonical(disk.workspace ?? null) !==
              canonical(workspace ?? null) ||
            win32.normalize(disk.path).toLowerCase() !==
              win32.join(directory, disk.slotId + ".vhdx").toLowerCase()
          );
        }) ||
        (staged.execution.state === "saved" &&
          (!request.retainExecution ||
            request.slotIds.length !== slots.length ||
            !staged.execution.dependencies.every((file) =>
              inside(this.directory(identity, m), file.path),
            )))
      )
        throw Error("Hyper-V checkout staging receipt mismatched");
      m.retention.staged = staged;
      await this.store(m);
      return staged;
    });
  }

  /** Storage can acknowledge only the exact stop point and every selected disk. */
  acceptCheckoutStorage(
    input: unknown,
    receipt: unknown,
    scope?: Readonly<{
      fence: CheckoutOperationFence;
      vmId: string;
      verifyReplicas(
        staging: HyperVRetention["staging"],
        disks: readonly Readonly<{
          slotId: string;
          replicaId: string;
          digest: string;
          sizeBytes: number;
        }>[],
      ): Promise<void>;
    }>,
  ): Promise<void> {
    const identity = vmAllocationIdentitySchema.parse(input);
    const accepted = hyperVStorageAcceptanceSchema.parse(receipt);
    return this.lock(identity, async () => {
      const m = await this.load(identity);
      const retention = m?.retention;
      if (!m || !retention?.staged)
        throw Error("Hyper-V checkout stop point not confirmed");
      this.fence(m, identity, true);
      if (
        scope &&
        (m.vmId !== scope.vmId ||
          retention.staged.vmId !== scope.vmId.toLowerCase() ||
          !hyperVReturnFenceMatches(scope.fence, identity) ||
          canonical(retention.request.captureFence ?? null) !==
            canonical(scope.fence))
      )
        throw Error("Hyper-V checkout acceptance fence changed");
      const { operationId, stopPointId, disks } = retention.staged;
      const sortDisks = <T extends { slotId: string }>(items: T[]) =>
        [...items].sort((a, b) => a.slotId.localeCompare(b.slotId));
      if (
        operationId !== accepted.operationId ||
        stopPointId !== accepted.stopPointId ||
        canonical(
          sortDisks(
            disks.map(({ slotId, digest, sizeBytes }) => ({
              slotId,
              digest,
              sizeBytes,
            })),
          ),
        ) !== canonical(sortDisks(accepted.disks))
      )
        throw Error(
          "Hyper-V storage acceptance does not cover the stopped disks",
        );
      if (scope && m.phase !== "released") {
        const { staging, captureReplicas } = retention.request;
        if (!captureReplicas)
          throw Error("Hyper-V accepted checkout has no bound replicas");
        await this.assertStorage(staging);
        await scope.verifyReplicas(
          staging,
          disks.map(({ slotId, digest, sizeBytes }) => {
            const target = captureReplicas.find(
              (replica) => replica.slotId === slotId,
            );
            if (!target)
              throw Error("Hyper-V accepted checkout replica is missing");
            return { ...target, digest, sizeBytes };
          }),
        );
      }
      retention.accepted = true;
      m.highestControlVersion = identity.controlVersion;
      m.identity = identity;
      await this.store(m);
    });
  }

  /** The capture fence identifies the save operation. The cleanup plan and
   * the allocation's native owner can have different operation IDs. */
  async captureStoppedCheckout(
    input: unknown,
    vmId: string,
    capture: CapturePlan,
    staging: HyperVRetention["staging"],
    receive: HyperVCheckoutReceiver,
    execution?: Readonly<{
      checkpoint: Pick<
        NativeCheckpointRef,
        | "checkpointId"
        | "registrationId"
        | "capabilityId"
        | "identityAuthorityId"
        | "scope"
      >;
      guestFlushOperationId?: string;
    }>,
  ): Promise<StoppedCheckoutProof> {
    const { checkoutId } = capture;
    if (capture.retainExecution && !checkoutId)
      throw Error(
        "Hyper-V execution capture requires its preallocated checkout ID",
      );
    const nativeCapture = capture.retainExecution ? execution : undefined;
    const checkpoint = nativeCapture?.checkpoint;
    const guestFlushOperationId = nativeCapture?.guestFlushOperationId;
    const identity = vmAllocationIdentitySchema.parse(input);
    const m = await this.load(identity);
    if (
      !m?.checkout ||
      m.vmId !== vmId ||
      !hyperVReturnFenceMatches(capture.fence, identity)
    )
      throw Error("Hyper-V capture allocation fence changed");
    const targets = capture.targets.map((target) => ({
      target,
      slotId:
        target.slot.kind === "system"
          ? m.checkout!.system.slotId
          : target.slot.slotId,
    }));
    if (
      new Set(targets.map(({ target }) => target.replicaId)).size !==
      targets.length
    )
      throw Error("Hyper-V capture replicas must be distinct");
    const staged = await this.stageCheckout(identity, {
      operationId: capture.fence.operationId,
      staging,
      slotIds: targets.map(({ slotId }) => slotId),
      captureFence: capture.fence,
      captureReplicas: targets.map(({ slotId, target }) => ({
        slotId,
        replicaId: target.replicaId,
      })),
      captureHash: sha({
        ...capture,
        targets: [...capture.targets].sort((a, b) =>
          canonical(a.slot).localeCompare(canonical(b.slot)),
        ),
        ...(checkpoint ? { checkpoint } : {}),
      }),
      retainExecution:
        capture.retainExecution && checkpoint?.scope.kind === "same_host",
      ...(guestFlushOperationId ? { guestFlushOperationId } : {}),
    });
    const disks = [];
    for (const { slotId, target } of targets) {
      const file = staged.disks.find((disk) => disk.slotId === slotId);
      if (!file) throw Error("Hyper-V capture disk missing");
      const receipt = await receive({
        fence: capture.fence,
        stopPointId: staged.stopPointId,
        target,
        file,
      });
      if (
        canonical(receipt.slot) !== canonical(target.slot) ||
        receipt.parentVersionId !== target.parentVersionId ||
        receipt.replicaId !== target.replicaId ||
        receipt.stopPointId !== staged.stopPointId ||
        receipt.logicalBytes !== file.logicalBytes ||
        !receipt.evidenceId
      )
        throw Error("Hyper-V capture receiver evidence changed");
      disks.push({
        slot: target.slot,
        parentVersionId: target.parentVersionId,
        replicaId: target.replicaId,
        stopPointId: staged.stopPointId,
        logicalBytes: file.logicalBytes,
        evidenceId: receipt.evidenceId,
      });
    }
    return {
      fence: capture.fence,
      stopPointId: staged.stopPointId,
      disks,
      ...(checkoutId && checkpoint && staged.execution.state === "saved"
        ? {
            nativeCheckpoint: {
              ...checkpoint,
              checkoutId,
              stopPointId: staged.stopPointId,
              nativeIdentityId: staged.vmId,
              compatibilityId: staged.execution.compatibility,
            },
          }
        : {}),
    };
  }

  retireCheckout(input: unknown, operationId: string, expectedVmId?: string) {
    return this.cleanup(
      input,
      true,
      undefined,
      undefined,
      operationId,
      expectedVmId,
    );
  }

  /** Holds the original checkout's native custody until the reader has unloaded it. */
  async withRetainedReplica<T>(
    selection: VmRetainedContentSelection,
    signal: AbortSignal,
    read: (
      source: Readonly<{
        guestOs: Spec["template"]["guestOs"];
        mountStateDirectory: string;
        replica: Awaited<ReturnType<typeof verifyCheckoutReadReplica>>;
      }>,
    ) => Promise<T>,
    archiveParentVersionId?: string,
  ): Promise<T> {
    const {
      identity,
      saveFence,
      stopPointId,
      slot,
      replicaId,
      evidenceId,
      locationRef,
    } = selection;
    return this.lock(identity, () =>
      this.standbyLock(this.file(identity) + ".checkout", async () => {
        signal.throwIfAborted();
        const m = await this.load(identity);
        const retention = m?.retention;
        const staged = retention?.staged;
        if (
          !m ||
          m.phase !== "released" ||
          !m.vmId ||
          !m.checkout ||
          !retention?.accepted ||
          !staged ||
          retention.claimedBy ||
          retention.releases?.some(
            (release) => release.replicaId === replicaId,
          ) ||
          m.vmId.toLowerCase() !== staged.vmId ||
          staged.operationId !== saveFence.operationId ||
          staged.stopPointId !== stopPointId ||
          canonical(retention.request.captureFence ?? null) !==
            canonical(saveFence) ||
          !hyperVReturnFenceMatches(saveFence, identity) ||
          identity.controlVersion > m.highestControlVersion ||
          (identity.controlVersion === m.highestControlVersion &&
            identity.operationId !== m.identity.operationId)
        )
          throw Error(
            "Hyper-V content requires an exact accepted and retired stop point",
          );
        const slotId =
          slot.kind === "system"
            ? m.checkout.system.slotId
            : m.checkout.workspaces.find(
                (workspace) => workspace.slotId === slot.slotId,
              )?.slotId;
        const target = retention.request.captureReplicas?.find(
          (candidate) =>
            candidate.replicaId === replicaId && candidate.slotId === slotId,
        );
        const file =
          target && staged.disks.find((disk) => disk.slotId === target.slotId);
        if (
          !file ||
          (slot.kind === "workspace") !== (file.workspace !== undefined)
        )
          throw Error("Hyper-V content slot or replica changed");
        const absent = await this.observe(identity, m, m.vmId);
        if (
          absent.presence !== "absent" ||
          !absent.inventoryComplete ||
          absent.directoryPresent
        )
          throw Error("Hyper-V content source VM retirement unconfirmed");
        const staging = retention.request.staging;
        await this.assertStorage(staging);
        const replica = await verifyCheckoutReadReplica(
          staging,
          file,
          {
            operationId: saveFence.operationId,
            replicaId,
            evidenceId,
            locationRef,
            ...(archiveParentVersionId && {
              capture: {
                fence: saveFence,
                stopPointId,
                target: {
                  slot,
                  replicaId,
                  parentVersionId: archiveParentVersionId,
                },
              },
            }),
          },
          signal,
        );
        await this.assertStorage(staging);
        signal.throwIfAborted();
        return read({
          guestOs: m.spec.template.guestOs,
          mountStateDirectory: this.options.manifestDirectory,
          replica,
        });
      }),
    );
  }

  // A cold parent may outlive the receiving VM when a later save still
  // references it. The allocation lock also serializes against a live restore.
  withRegistryStageRelease<T>(
    identity: VmAllocationIdentity,
    head: string,
    erase: () => Promise<T>,
  ) {
    return this.lock(identity, async () => {
      await mkdir(this.options.manifestDirectory, {
        recursive: true,
        mode: 0o700,
      });
      return this.standbyLock(this.file(identity) + ".checkout", async () => {
        const m = await this.load(identity);
        if (!m) return erase();
        const retained = m.retention;
        if (m.phase !== "released" || retained?.claimedBy)
          throw Error("Hyper-V stage still in use");
        const absent = await this.observe(identity, m, m.vmId ?? undefined);
        if (
          absent.presence !== "absent" ||
          !absent.inventoryComplete ||
          absent.directoryPresent
        )
          throw Error("Hyper-V stage retirement unconfirmed");
        for (const disk of retained?.staged?.disks ?? []) {
          if (
            !disk.parentLayers.some(
              (layer) =>
                win32.normalize(layer.path).toLowerCase() ===
                win32.normalize(head).toLowerCase(),
            )
          )
            continue;
          const target = retained?.request.captureReplicas?.find(
            (t) => t.slotId === disk.slotId,
          );
          if (
            !target ||
            !retained?.releases?.some(
              (r) =>
                r.replicaId === target.replicaId &&
                r.verifiedAtMs !== undefined,
            )
          )
            throw Error("Hyper-V retained child requires staged parent");
        }
        return erase();
      });
    });
  }

  async releaseCheckoutReplica(
    input: unknown,
    grant: unknown,
    io: Readonly<{
      identify(scope: CheckoutReplicaFiles): Promise<string>;
      erase(
        scope: CheckoutReplicaFiles,
        expectedFileIdentity: string,
        alreadyReleased: boolean,
      ): Promise<void>;
    }>,
  ): Promise<HyperVCheckoutReplicaReleaseProof> {
    const identity = vmAllocationIdentitySchema.parse(input);
    const release = hyperVCheckoutReplicaReleaseSchema.parse(grant);
    return this.lock(identity, () =>
      this.standbyLock(this.file(identity) + ".checkout", async () => {
        const m = await this.load(identity);
        const retention = m?.retention;
        if (
          !m ||
          m.phase !== "released" ||
          !retention?.accepted ||
          !retention.staged ||
          retention.claimedBy ||
          m.identity.operationId !== identity.operationId ||
          m.highestControlVersion !== identity.controlVersion ||
          m.vmId?.toLowerCase() !== release.vmId ||
          retention.staged.vmId !== release.vmId ||
          canonical(retention.request.captureFence ?? null) !==
            canonical(release.saveFence) ||
          !hyperVReturnFenceMatches(release.saveFence, identity)
        )
          throw Error(
            "Hyper-V release requires the exact retired checkout owner",
          );
        this.fence(m, identity, true);
        const absent = await this.observe(identity, m, m.vmId);
        if (
          absent.presence !== "absent" ||
          !absent.inventoryComplete ||
          absent.directoryPresent
        )
          throw Error("Hyper-V release could not confirm native VM absence");
        const target = retention.request.captureReplicas?.find(
          ({ replicaId }) => replicaId === release.replicaId,
        );
        const file =
          target &&
          retention.staged.disks.find(({ slotId }) => slotId === target.slotId);
        if (
          !file ||
          file.digest !== release.digest ||
          file.sizeBytes !== release.sizeBytes
        )
          throw Error("Hyper-V release does not match the captured replica");
        const scope = {
          staging: retention.request.staging,
          file,
          operationId: release.saveFence.operationId,
          replicaId: release.replicaId,
        };
        await this.assertStorage(scope.staging);
        let record = retention.releases?.find(
          ({ replicaId }) => replicaId === release.replicaId,
        );
        if (record && record.operationId !== release.releaseOperationId)
          throw Error("Hyper-V replica release operation changed");
        if (!record) {
          record = {
            operationId: release.releaseOperationId,
            replicaId: release.replicaId,
            evidenceId: randomUUID(),
            fileIdentity: await io.identify(scope),
          };
          (retention.releases ??= []).push(record);
          await this.store(m);
        }
        await io.erase(
          scope,
          record.fileIdentity,
          record.verifiedAtMs !== undefined,
        );
        await this.assertStorage(scope.staging);
        if (record.verifiedAtMs === undefined) {
          record.verifiedAtMs = Date.now();
          await this.store(m);
        }
        return {
          ...release,
          presence: "absent",
          evidenceId: record.evidenceId,
          verifiedAtMs: record.verifiedAtMs,
        };
      }),
    );
  }

  /** Same registered VM, on this Runtime only. Storage's disk versions can
   * still be forked from their independent, accepted copies. */
  async restoreCheckoutExecution(
    input: unknown,
    target: unknown,
    volumes: unknown,
    rawPolicy: unknown,
    access: HyperVCheckoutAccess,
  ): Promise<HyperVCheckoutRestoreResult> {
    const policy = hyperVRestorePolicySchema.parse(rawPolicy);
    if (policy === "off") return { mode: "disk", reason: "execution_off" };
    const previous = vmAllocationIdentitySchema.parse(input);
    const request = hyperVRequestSchema.parse(target);
    const next = request.identity;
    const key = this.owner(next);
    const checkout = hyperVCheckoutSchema.parse(volumes);
    const disk = (reason: string) => {
      if (policy === "require") throw Error(reason);
      return { mode: "disk" as const, reason };
    };
    if (
      this.owner(previous) === key ||
      previous.installationId !== next.installationId ||
      previous.runtimeIdentityId !== next.runtimeIdentityId ||
      previous.purpose !== "tenant" ||
      next.purpose !== "tenant"
    )
      return disk("hyperv_execution_requires_same_runtime_and_new_lease");
    const locked = [previous, next].sort((a, b) =>
      this.owner(a).localeCompare(this.owner(b)),
    );
    const restore = async (): Promise<HyperVCheckoutRestoreResult> => {
      const source = await this.load(previous);
      const retention = source?.retention;
      const staged = retention?.staged;
      if (
        !source?.checkout ||
        !source.vmId ||
        source.phase !== "owned" ||
        !retention?.accepted ||
        !staged ||
        staged.execution.state !== "saved"
      )
        return disk("hyperv_saved_execution_unavailable");
      this.fence(source, previous, true);
      if (retention.claimedBy && retention.claimedBy !== key)
        return disk("hyperv_saved_execution_already_claimed");
      const { identity: _, ...spec } = request;
      const requestHash = allocationSpecHash(spec, checkout);
      const slots = [checkout.system, ...checkout.workspaces];
      const workspaceIds = ({ workspaces }: HyperVCheckout) =>
        workspaces.map(({ slotId, diskId, partitionId }) => ({
          slotId,
          diskId,
          partitionId,
        }));
      const topology = (value: Spec) => [
        value.resources,
        value.switchName,
        value.template,
        value.toolDisk ?? null,
        value.linuxProjectOwner ?? null,
        value.engineStorage?.backingId ?? null,
        value.engineStorage?.path ?? null,
      ];
      const savedExecution = staged.execution;
      if (
        canonical(topology(spec)) !== canonical(topology(source.spec)) ||
        checkout.system.slotId !== source.checkout.system.slotId ||
        canonical(workspaceIds(checkout)) !==
          canonical(workspaceIds(source.checkout)) ||
        slots.some((slot) => {
          const layer = slot.layers.at(-1);
          const saved = staged.disks.find(
            (disk) => disk.slotId === slot.slotId,
          );
          return (
            slot.source !== "version" ||
            !saved ||
            layer?.digest !== saved.digest ||
            layer.dataWriteGuid !== saved.dataWriteGuid
          );
        })
      )
        return disk("hyperv_saved_execution_configuration_changed");
      let m = await this.load(next);
      if (
        m &&
        (!m.checkoutOrigin ||
          m.checkoutOrigin.operationId !== staged.operationId ||
          m.checkoutOrigin.requestHash !== requestHash ||
          m.vmId !== source.vmId ||
          retention.claimedBy !== key)
      )
        return disk("hyperv_execution_target_already_allocated");
      if (m) {
        if (m.phase !== "owned" || m.retention)
          return disk("hyperv_execution_target_terminated");
        this.fence(m, next, true);
        if (m.checkoutOrigin?.active) {
          const observed = await this.observe(next, m);
          if (
            observed.presence !== "present" ||
            observed.vm?.state !== "running"
          )
            throw Error("Hyper-V restored execution is no longer running");
          return {
            mode: "execution",
            inspection: this.inspection(next, observed, m),
          };
        }
      }
      if (source.spec.engineStorage)
        await this.assertStorage(source.spec.engineStorage);
      const command = (
        phase: NonNullable<HyperVNativeCommand["checkoutResume"]>["phase"],
      ) =>
        this.command({
          ...this.native(previous, source, "resume-checkout"),
          retention: retention.request,
          checkoutResume: {
            phase,
            allocationKey: key,
            operationId: staged.operationId,
            compatibility: savedExecution.compatibility,
            disks: staged.disks.map(({ slotId, digest }) => ({
              slotId,
              digest,
            })),
          },
          ...(m?.bootstrapReceipt
            ? { checkoutHostPublicKey: m.bootstrapReceipt.hostPublicKey }
            : {}),
        });
      if (!retention.claimedBy) {
        try {
          z.object({ compatible: z.literal(true) })
            .strict()
            .parse(await command("verify"));
        } catch {
          return disk("hyperv_saved_execution_native_verification_failed");
        }
      }
      try {
        const proof = await access.fence(previous, next, source.vmId);
        if (
          proof.previousAccessRevoked !== true ||
          proof.writesFenced !== true ||
          !checkoutFenceMatches(proof.previous, previous) ||
          !checkoutFenceMatches(proof.next, next) ||
          proof.previous.operationId !== staged.operationId ||
          proof.previous.leaseId === proof.next.leaseId ||
          proof.checkpoint.scope.kind !== "same_host" ||
          proof.checkpoint.nativeIdentityId !== source.vmId ||
          proof.checkpoint.stopPointId !== staged.stopPointId ||
          proof.checkpoint.compatibilityId !== savedExecution.compatibility ||
          !proof.writableBranchId ||
          !proof.evidenceId
        )
          throw Error("hyperv_execution_lease_fence_unverified");
      } catch (error) {
        if (!retention.claimedBy)
          return disk("hyperv_execution_lease_fence_unverified");
        throw error;
      }
      if (!retention.claimedBy) {
        retention.claimedBy = key;
        await this.store(source);
      }
      if (!m) {
        const { engineStorage: __, ...targetSpec } = spec;
        const physicalSpec = {
          ...targetSpec,
          ...(source.spec.engineStorage
            ? { engineStorage: source.spec.engineStorage }
            : {}),
        };
        m = {
          version: 1,
          identity: next,
          highestControlVersion: next.controlVersion,
          phase: "owned",
          vmId: source.vmId,
          spec: physicalSpec,
          specHash: allocationSpecHash(physicalSpec, source.checkout),
          checkout: source.checkout,
          checkoutOrigin: {
            directoryKey:
              source.checkoutOrigin?.directoryKey ?? this.owner(previous),
            ownerSpecHash:
              source.checkoutOrigin?.ownerSpecHash ?? source.specHash,
            requestHash,
            operationId: staged.operationId,
            active: false,
          },
        };
        if (!(await this.claim(m)))
          throw Error("Hyper-V execution target ownership changed");
      }
      const checkRunning = (raw: unknown) => {
        const observed = parseNativeObservation(raw);
        if (
          !observed.vm ||
          !this.owns(next, m!, observed.vm) ||
          !this.matches(observed.vm, m!) ||
          observed.vm.state !== "running"
        )
          throw Error("Hyper-V execution restore remains unconfirmed");
        return observed;
      };
      checkRunning(await command("start"));
      if (!m.bootstrapReceipt) {
        const evidence = await access.rekey(request, source.vmId);
        const guest = hyperVGuestBootstrapRequestSchema.parse(evidence.request);
        const receipt = hyperVGuestBootstrapReceiptSchema.parse(
          evidence.receipt,
        );
        if (
          canonical(guest.identity) !== canonical(next) ||
          guest.vmId !== source.vmId ||
          guest.guestOs !== spec.template.guestOs ||
          guest.architecture !== spec.template.architecture ||
          guest.clientPublicKeyFingerprint !==
            hyperVPublicKeyFingerprint(guest.clientPublicKey) ||
          (spec.linuxBootstrap &&
            canonical(spec.linuxBootstrap) !==
              canonical({
                nonce: guest.nonce,
                account: guest.account,
                clientPublicKey: guest.clientPublicKey,
                clientPublicKeyFingerprint: guest.clientPublicKeyFingerprint,
              })) ||
          !bootstrapMatches(receipt, guest)
        )
          throw Error(
            "Hyper-V restored execution guest lease was not verified",
          );
        m.bootstrapRequest = guest;
        m.bootstrapReceipt = receipt;
        m.bootstrapState = "applied";
        await this.store(m);
      }
      const observed = checkRunning(await command("activate"));
      m.checkoutOrigin!.active = true;
      await this.store(m);
      return {
        mode: "execution",
        inspection: this.inspection(next, observed, m),
      };
    };
    return this.lock(locked[0]!, () =>
      this.lock(locked[1]!, () =>
        this.standbyLock(this.file(previous) + ".checkout", restore),
      ),
    );
  }
  inspect(
    input: unknown,
    expectedVmId?: string,
    completedAttempt?: HyperVProvisionAttempt,
  ): Promise<HyperVInspection> {
    const identity = vmAllocationIdentitySchema.parse(input);
    return this.lock(identity, async () => {
      try {
        const m = await this.load(identity);
        if (
          (m?.checkoutOrigin && !m.checkoutOrigin.active) ||
          m?.retention?.claimedBy
        )
          return this.unknown(identity, "checkout_execution_custody_changed");
        if (expectedVmId && m?.vmId && m.vmId !== expectedVmId)
          return this.unknown(identity, "native_vm_id_changed");
        const o = await this.observe(
          identity,
          m,
          expectedVmId,
          completedAttempt,
        );
        const result = await this.toolVolumeInspection(
          identity,
          o,
          m,
          "inspect",
        );
        return expectedVmId && result.presence === "absent"
          ? { ...result, absentVmId: expectedVmId }
          : result;
      } finally {
        if (completedAttempt)
          this.closeProvisionInspection(identity, completedAttempt);
      }
    });
  }
  // Power control keeps the original manifest and all disks. Never call the cleanup path.
  power(
    input: unknown,
    vmId: string,
    action: import("@hitchlet/contracts/admin").InstancePowerAction,
  ): Promise<HyperVInspection> {
    const identity = vmAllocationIdentitySchema.parse(input);
    return this.lock(identity, async () => {
      const m = await this.load(identity);
      if (
        !m ||
        m.phase !== "owned" ||
        m.vmId !== vmId ||
        canonical(m.identity) !== canonical(identity)
      )
        return this.unknown(identity, "power_target_changed");
      this.fence(m, identity);
      this.provisionInspection?.close(this.owner(identity));
      if (m.vmId) this.options.standbyGuest?.close(m.vmId);
      const read = async () => {
        const o = await this.observe(identity, m);
        if (
          o.presence !== "present" ||
          !o.inventoryComplete ||
          !o.vm ||
          o.vm.id !== vmId ||
          !this.owns(identity, m, o.vm) ||
          !this.matches(o.vm, m)
        )
          throw Error("Hyper-V power target unavailable");
        return o;
      };
      let current = await read();
      if (action !== "wake") {
        if (current.vm?.state !== "running")
          return this.unknown(identity, "vm_not_running");
        await this.command(
          this.native(
            identity,
            m,
            action === "shutdown" || action === "restart" ? "shutdown" : "stop",
          ),
        );
        current = await read();
        if (current.vm?.state !== "stopped")
          return this.unknown(identity, "stop_not_observed");
      }
      if (
        action === "restart" ||
        action === "forceRestart" ||
        action === "wake"
      ) {
        if (current.vm?.state !== "stopped")
          return this.unknown(identity, "vm_not_stopped");
        await this.command(this.native(identity, m, "start"));
        current = await read();
        if (
          (m.spec.toolDisk || m.spec.project) &&
          m.bootstrapRequest &&
          m.bootstrapReceipt
        ) {
          const confirmed = await this.toolVolumeInspection(
            identity,
            current,
            m,
            "apply",
            true,
          );
          if (confirmed.bootstrapStatus !== "applied")
            return this.unknown(identity, "guest_tool_volume_unconfirmed");
          return confirmed;
        }
      }
      return this.toolVolumeInspection(identity, current, m, "inspect");
    });
  }

  private async toolVolumeInspection(
    identity: VmAllocationIdentity,
    native: Observation,
    m: Manifest | null,
    action: "inspect" | "apply",
    waitForGuest = false,
  ): Promise<HyperVInspection> {
    let view = this.inspection(identity, native, m);
    if (!m || !view.vm || identity.operationId !== m.identity.operationId)
      return view;
    if (
      (!m.spec.toolDisk && !m.spec.project) ||
      !m.bootstrapRequest ||
      !m.bootstrapReceipt
    )
      return view;

    const request = m.bootstrapRequest,
      original = m.bootstrapReceipt;
    const guest = this.options.guestBootstrap;
    const deadline = currentCommandDeadlineMs() ?? Date.now() + 30_000;
    while (
      guest &&
      view.vm?.state === "running" &&
      this.matches(view.vm, m) &&
      view.vm.id === request.vmId &&
      Date.now() < deadline
    ) {
      try {
        const observed = hyperVGuestBootstrapObservationSchema.parse(
          action === "inspect"
            ? await guest.inspect(request, deadline)
            : await guest.apply(request, deadline, original.hostKeyFingerprint),
        );
        if (observed.status === "applied") {
          if (
            Date.now() >= deadline ||
            observed.hostKeyFingerprint !== original.hostKeyFingerprint ||
            !bootstrapMatches(observed, request)
          )
            break;
          if (action === "inspect") return view;
          view = this.inspection(identity, await this.observe(identity, m), m);
          if (
            view.vm?.id === request.vmId &&
            view.vm.state === "running" &&
            this.matches(view.vm, m)
          )
            return view;
          break;
        }
        if (observed.status === "not_applied") break;
      } catch {
        // PowerShell Direct can become available after Hyper-V reports Running.
      }
      if (!waitForGuest) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await delay(Math.min(1_000, remaining));
    }
    const { bootstrapReceipt: _, ...unconfirmed } = view;
    return {
      ...unconfirmed,
      bootstrapStatus: "unknown",
      reason: "guest_tool_volume_unconfirmed",
    };
  }
  stop(
    input: unknown,
    projectDisposition?: "save" | "discard",
  ): Promise<HyperVInspection> {
    return this.cleanup(input, false, undefined, projectDisposition);
  }
  destroy(
    input: unknown,
    orphanedVmId?: string,
    projectDisposition?: "save" | "discard",
  ): Promise<HyperVInspection> {
    return this.cleanup(input, true, orphanedVmId, projectDisposition);
  }

  console(input: unknown): Promise<HyperVConsoleResult> {
    const request = hyperVConsoleRequestSchema.parse(input);
    return this.lock(request.identity, async () => {
      const m = await this.load(request.identity);
      if (!m) throw Error("Console allocation missing");
      this.fence(m, request.identity);
      const observed = await this.observe(request.identity, m);
      if (
        Date.parse(request.expiresAt) <= Date.now() ||
        m.phase !== "owned" ||
        m.spec.template.guestOs !== "windows" ||
        m.bootstrapState !== "applied" ||
        !m.bootstrapReceipt ||
        observed.presence !== "present" ||
        !observed.inventoryComplete ||
        !observed.vm ||
        observed.vm.state !== "running" ||
        !this.owns(request.identity, m, observed.vm) ||
        !this.matches(observed.vm, m) ||
        canonical(m.identity) !== canonical(request.identity)
      )
        throw Error("Console allocation is not accessible");
      const base = {
        identity: request.identity,
        commandId: request.commandId,
        account: m.bootstrapReceipt.account,
      };
      const inputAction = !["access", "frame"].includes(request.action.kind);
      const commands = m.consoleCommands ?? [];
      const digest = sha(request.action);
      const existing = commands.find((c) => c.id === request.commandId);
      if (existing) {
        if (existing.hash !== digest) throw Error("Console command ID reused");
        return { ...base, status: existing.state };
      }
      if (inputAction) {
        if (commands.length >= 4096)
          throw Error("Console command journal is full");
        // Persist uncertainty BEFORE an input side effect; a lost reply never retypes a key/password.
        commands.push({
          id: request.commandId,
          hash: digest,
          state: "unknown",
        });
        m.consoleCommands = commands;
        await this.store(m);
      }
      let result: HyperVConsoleResult;
      try {
        if (Date.parse(request.expiresAt) <= Date.now())
          throw Error("Console lease expired");
        const native = await this.command({
          ...this.native(request.identity, m, "console"),
          console: request.action,
        });
        result = hyperVConsoleResultSchema.parse({
          ...base,
          ...z
            .object({
              status: z.enum(["available", "captured", "completed"]),
              frame: hyperVConsoleResultSchema.shape.frame,
            })
            .strict()
            .parse(native),
        });
        const expected =
          request.action.kind === "access"
            ? "available"
            : request.action.kind === "frame"
              ? "captured"
              : "completed";
        if (
          result.status !== expected ||
          (request.action.kind === "frame" &&
            (!result.frame ||
              result.frame.width !== request.action.width ||
              result.frame.height !== request.action.height ||
              Buffer.from(result.frame.dataBase64, "base64").length !==
                request.action.width * request.action.height * 2))
        )
          throw Error("Console response mismatch");
      } catch {
        if (inputAction) return { ...base, status: "unknown" };
        throw Error("Console read unavailable");
      }
      if (inputAction) {
        commands[commands.length - 1]!.state = "completed";
        await this.store(m);
      }
      return result;
    });
  }

  consoleCredentials(input: unknown): Promise<HyperVInteractiveReceipt> {
    const request = hyperVInteractiveRequestSchema.parse(input);
    return this.lock(request.identity, async () => {
      const m = await this.load(request.identity);
      if (!m) throw Error("Interactive allocation missing");
      this.fence(m, request.identity);
      const observation = await this.observe(request.identity, m);
      if (
        Date.parse(request.expiresAt) <= Date.now() ||
        m.phase !== "owned" ||
        m.spec.template.guestOs !== "windows" ||
        m.bootstrapState !== "applied" ||
        m.bootstrapReceipt?.account !== "workspace" ||
        observation.presence !== "present" ||
        !observation.inventoryComplete ||
        !observation.vm ||
        observation.vm.state !== "running" ||
        !this.owns(request.identity, m, observation.vm) ||
        !this.matches(observation.vm, m) ||
        canonical(m.identity) !== canonical(request.identity)
      )
        throw Error("Interactive allocation is not accessible");
      if (
        m.interactive &&
        (m.interactive.nonce !== request.nonce ||
          m.interactive.passwordHash !== request.passwordHash)
      )
        throw Error("Interactive intent changed");
      const base = {
        identity: request.identity,
        nonce: request.nonce,
        passwordHash: request.passwordHash,
        account: "workspace" as const,
      };
      if (!this.options.guestInteractive)
        throw Error("Interactive guest channel unavailable");
      if (
        request.mode === "prepare" &&
        createHash("sha256").update(request.password!).digest("hex") !==
          request.passwordHash
      )
        throw Error("Interactive material mismatch");
      const guest = {
        identity: request.identity,
        nonce: request.nonce,
        passwordHash: request.passwordHash,
        account: "workspace" as const,
        vmId: observation.vm.id,
        guestOs: "windows" as const,
        architecture: "amd64" as const,
      };
      const deadline = Math.min(
        Date.parse(request.expiresAt),
        Date.now() + 30000,
        currentCommandDeadlineMs() ?? Infinity,
      );
      const inspect = async () => {
        const value = hyperVGuestInteractiveReceiptSchema.parse(
          await this.options.guestInteractive!.inspect(guest, deadline),
        );
        for (const [key, valueExpected] of Object.entries(guest))
          if (
            canonical(value[key as keyof typeof value]) !==
            canonical(valueExpected)
          )
            throw Error("Interactive guest receipt mismatch");
        return value;
      };
      let status: HyperVInteractiveReceipt["status"] = "unknown";
      try {
        let receipt = await inspect();
        if (
          receipt.status === "not_applied" &&
          request.mode === "prepare" &&
          !m.interactive
        ) {
          // Persist BEFORE the only possible password mutation. Unknown never repeats it.
          m.interactive = {
            nonce: request.nonce,
            passwordHash: request.passwordHash,
            state: "attempted",
          };
          await this.store(m);
          if (Date.now() >= deadline)
            throw Error("Interactive deadline expired");
          await this.options.guestInteractive.apply(
            guest,
            request.password!,
            deadline,
          );
          receipt = await inspect();
        }
        // Absence after an attempted call is uncertainty, never permission to reset again.
        status =
          receipt.status === "not_applied" && m.interactive
            ? "unknown"
            : receipt.status;
        const after = await this.observe(request.identity, m);
        if (
          Date.now() >= deadline ||
          after.presence !== "present" ||
          !after.inventoryComplete ||
          !after.vm ||
          after.vm.id !== guest.vmId ||
          after.vm.state !== "running" ||
          !this.owns(request.identity, m, after.vm) ||
          !this.matches(after.vm, m)
        )
          status = "unknown";
      } catch {
        status = "unknown";
      }
      if (m.interactive) {
        m.interactive.state = status === "applied" ? "applied" : "unknown";
        await this.store(m);
      }
      return hyperVInteractiveReceiptSchema.parse({ ...base, status });
    });
  }

  bootstrapApply(
    input: unknown,
    attempt?: HyperVProvisionAttempt,
  ): Promise<HyperVInspection> {
    const request = hyperVGuestBootstrapRequestSchema.parse(input);
    return this.lock(request.identity, () =>
      this.finishUnusableInspection(
        request.identity,
        attempt,
        this.bootstrapOwned(request, attempt),
        (result) => result.bootstrapStatus === "applied",
      ),
    );
  }

  private async bootstrapOwned(
    request: HyperVGuestBootstrapRequest,
    attempt?: HyperVProvisionAttempt,
  ): Promise<HyperVInspection> {
    const identity = request.identity;
    const m = await this.load(identity);
    if (!m) return this.unknown(identity, "bootstrap_manifest_missing");
    this.fence(m, identity);
    const observed = await this.observe(identity, m, undefined, attempt);
    if (
      m.phase !== "owned" ||
      observed.presence !== "present" ||
      !observed.vm ||
      !this.owns(identity, m, observed.vm) ||
      observed.vm.id !== request.vmId ||
      observed.vm.state !== "running" ||
      !this.matches(observed.vm, m)
    )
      return this.unknown(
        identity,
        "bootstrap_native_identity_or_state_changed",
      );
    if (
      canonical(request.toolDisk ?? null) !==
        canonical(m.spec.toolDisk ?? null) ||
      request.projectVolumeId !== m.spec.project?.disk.base.volumeId ||
      request.guestOs !== m.spec.template.guestOs ||
      request.architecture !== m.spec.template.architecture ||
      canonical(m.identity) !== canonical(identity)
    )
      throw Error(
        "Hyper-V bootstrap request does not match frozen environment",
      );
    if (
      hyperVPublicKeyFingerprint(request.clientPublicKey) !==
      request.clientPublicKeyFingerprint
    )
      throw Error("Hyper-V bootstrap client key fingerprint mismatch");
    if (
      m.bootstrapRequest &&
      canonical(m.bootstrapRequest) !== canonical(request)
    )
      throw Error("Hyper-V bootstrap request changed");
    if (request.guestOs === "linux") {
      const {
        identity: _,
        vmId,
        guestOs,
        architecture,
        toolDisk,
        ...seed
      } = request;
      const hostPublicKey = observed.vm.linuxHostPublicKey;
      if (
        !m.spec.linuxBootstrap ||
        canonical(seed) !== canonical(m.spec.linuxBootstrap) ||
        !hostPublicKey ||
        (m.bootstrapReceipt &&
          m.bootstrapReceipt.hostPublicKey !== hostPublicKey)
      )
        return this.unknown(identity, "linux_seed_identity_unconfirmed");
      if (!m.bootstrapReceipt) {
        const { clientPublicKey: __, ...publicRequest } = request;
        m.bootstrapRequest = request;
        m.bootstrapReceipt = hyperVGuestBootstrapReceiptSchema.parse({
          ...publicRequest,
          hostPublicKey,
          hostKeyFingerprint: hyperVPublicKeyFingerprint(hostPublicKey),
          status: "applied",
          observedAt: new Date().toISOString(),
        });
        m.bootstrapState = "applied";
        await this.store(m);
      }
      return this.inspection(identity, observed, m);
    }
    if (this.retainedWindows(m))
      return this.bootstrapRetainedWindows(m, request, observed);
    if (m.bootstrapReceipt) {
      await this.mountCheckoutWorkspaces(m, request);
      return this.toolVolumeInspection(identity, observed, m, "apply");
    }
    if (!this.options.guestBootstrap)
      return this.inspection(identity, observed, m);
    const deadlineMs = currentCommandDeadlineMs() ?? Date.now() + 30_000;
    if (deadlineMs <= Date.now())
      throw Error("Hyper-V bootstrap deadline expired");
    const guest = this.options.guestBootstrap;
    // The first apply on an unused standby already checks the guest's
    // persisted state before changing it. Retries still inspect first.
    const firstStandbyApply = m.standby !== undefined && !m.bootstrapRequest;
    m.identity = identity;
    m.highestControlVersion = identity.controlVersion;
    m.bootstrapRequest = request;
    m.bootstrapState = "pending";
    await this.store(m);
    let stage = firstStandbyApply ? "apply" : "inspect";
    let failureReason: string | undefined;
    let confirmedObservation: Observation | undefined;
    try {
      const prior = firstStandbyApply
        ? undefined
        : hyperVGuestBootstrapObservationSchema.parse(
            await measureHyperV("guest.inspect", request.vmId, () =>
              guest.inspect(request, deadlineMs, m.standby?.hostKeyFingerprint),
            ),
          );
      if (Date.now() >= deadlineMs) throw Error("bootstrap_deadline_expired");
      let receipt = prior;
      if (!receipt || receipt.status === "not_applied") {
        stage = "apply";
        receipt = hyperVGuestBootstrapObservationSchema.parse(
          await measureHyperV("guest.apply", request.vmId, () =>
            guest.apply(
              request,
              deadlineMs,
              undefined,
              m.standby?.hostKeyFingerprint,
            ),
          ),
        );
      }
      if (
        receipt.status !== "applied" ||
        Date.now() >= deadlineMs ||
        !bootstrapMatches(receipt, request) ||
        (m.standby?.hostKeyFingerprint &&
          receipt.hostKeyFingerprint !== m.standby.hostKeyFingerprint)
      )
        throw Error("bootstrap_receipt_unknown_or_mismatched");
      // A newly claimed standby's pinned PowerShell Direct reply confirms
      // binding to this GUID. The previously observed address is only used
      // for the pinned SSH probe. Delivery still requires a fresh native
      // read after that probe. Other guests keep the immediate readback.
      if (
        firstStandbyApply &&
        m.standby?.hostKeyFingerprint &&
        observed.vm.ipv4.some(isIPv4)
      ) {
        confirmedObservation = observed;
      } else {
        stage = "confirm";
        const confirmed = await this.observe(identity, m, undefined, attempt);
        if (
          confirmed.presence !== "present" ||
          !confirmed.vm ||
          !this.owns(identity, m, confirmed.vm) ||
          confirmed.vm.id !== request.vmId ||
          !this.matches(confirmed.vm, m) ||
          confirmed.vm.state !== "running"
        )
          throw Error("bootstrap_native_readback_changed");
        if (!request.toolDisk) confirmedObservation = confirmed;
      }
      await this.mountCheckoutWorkspaces(m, request);
      m.bootstrapReceipt = {
        ...receipt,
        ...(this.options.windowsFirstBoot &&
        m.spec.template.parentDisks &&
        this.options.guestInteractive &&
        receipt.account === "workspace"
          ? { managedConsole: true }
          : {}),
      };
      m.bootstrapState = "applied";
    } catch (error) {
      m.bootstrapState = "unknown";
      // Only closed, non-secret categories leave the channel; never copy native diagnostics.
      const codes = new Map([
        ["Guest bootstrap channel failed", "channel_failed"],
        ["Guest bootstrap channel unavailable", "channel_unavailable"],
        ["Guest bootstrap outcome unknown: timeout", "timed_out"],
        ["Guest bootstrap response invalid", "invalid_response"],
        ["Guest bootstrap receipt identity mismatch", "receipt_mismatch"],
        ["Guest bootstrap host key mismatch", "key_mismatch"],
        ["Guest bootstrap deadline expired", "deadline_expired"],
        ["bootstrap_deadline_expired", "deadline_expired"],
        ["bootstrap_receipt_unknown_or_mismatched", "receipt_unconfirmed"],
        ["bootstrap_native_readback_changed", "native_changed"],
      ]);
      failureReason = `guest_bootstrap_${stage}_${codes.get(error instanceof Error ? error.message : "") ?? "unclassified"}`;
    }
    await this.store(m);
    const view = this.inspection(
      identity,
      confirmedObservation ??
        (await this.observe(identity, m, undefined, attempt)),
      m,
    );
    return failureReason && !view.reason
      ? { ...view, reason: failureReason }
      : view;
  }

  private retainedWindows(m: Manifest) {
    return (
      m.spec.template.guestOs === "windows" &&
      m.checkout?.system.source === "version" &&
      !m.checkoutOrigin
    );
  }

  private async bootstrapRetainedWindows(
    m: Manifest,
    request: HyperVGuestBootstrapRequest,
    observation: Observation,
  ): Promise<HyperVInspection> {
    const { identity, vmId } = request;
    const guest = this.options.guestBootstrap;
    if (!guest?.rekey)
      return this.unknown(identity, "windows_checkout_rekey_unavailable");
    const deadline = currentCommandDeadlineMs() ?? Date.now() + 30_000;
    if (!m.bootstrapReceipt) {
      if (observation.vm?.switchNames[0] !== "")
        return this.unknown(identity, "windows_checkout_network_not_isolated");
      m.bootstrapRequest = request;
      m.bootstrapState = "pending";
      await this.store(m);
      try {
        const receipt = hyperVGuestBootstrapReceiptSchema.parse(
          await guest.rekey(request, deadline),
        );
        if (!bootstrapMatches(receipt, request))
          throw Error("Hyper-V retained guest receipt changed");
        await this.mountCheckoutWorkspaces(m, request);
        m.bootstrapReceipt = receipt;
        // Persist the authenticated rotation before attempting network activation.
        await this.store(m);
      } catch {
        return this.unknown(identity, "windows_checkout_rekey_unconfirmed");
      }
    }
    try {
      const readback = hyperVGuestBootstrapReceiptSchema.parse(
        await guest.inspect(request, deadline),
      );
      if (
        !bootstrapMatches(readback, request) ||
        readback.hostKeyFingerprint !== m.bootstrapReceipt.hostKeyFingerprint
      )
        throw Error("Hyper-V retained guest readback changed");
      const connected = parseNativeObservation(
        await this.command(this.native(identity, m, "connect-checkout")),
      );
      if (
        connected.presence !== "present" ||
        !connected.vm ||
        connected.vm.id !== vmId ||
        !this.owns(identity, m, connected.vm) ||
        !this.matches(connected.vm, m) ||
        connected.vm.state !== "running" ||
        connected.vm.switchNames[0] !== m.spec.switchName
      )
        throw Error("Hyper-V retained guest network activation unconfirmed");
      m.bootstrapState = "applied";
      await this.store(m);
      return this.inspection(identity, connected, m);
    } catch {
      return this.unknown(identity, "windows_checkout_activation_unconfirmed");
    }
  }

  private async mountCheckoutWorkspaces(
    m: Manifest,
    request: HyperVGuestBootstrapRequest,
  ) {
    if (request.guestOs !== "windows" || !m.checkout?.workspaces.length) return;
    z.object({ status: z.literal("mounted") })
      .strict()
      .parse(
        await this.command({
          ...this.native(request.identity, m, "mount-checkout"),
          workspaceAccount: request.account,
          ...(this.options.workspaceCredentialFile
            ? { workspaceCredentialFile: this.options.workspaceCredentialFile }
            : {}),
        }),
      );
  }

  private async reconcileOwned(
    request: HyperVRequest,
    attempt?: HyperVProvisionAttempt,
    checkout?: HyperVCheckout,
    prepareAccess?: HyperVPrepareCheckoutAccess,
  ): Promise<HyperVInspection> {
    const identity = request.identity;
    if (
      request.linuxProjectOwner &&
      (!request.linuxBootstrap || identity.purpose !== "tenant")
    )
      throw Error("Invalid Hyper-V project owner");
    if (
      request.linuxBootstrap &&
      (request.template.guestOs !== "linux" ||
        request.template.generation !== 2 ||
        (request.template.parentDisks && !checkout) ||
        request.toolDisk ||
        hyperVPublicKeyFingerprint(request.linuxBootstrap.clientPublicKey) !==
          request.linuxBootstrap.clientPublicKeyFingerprint)
    )
      throw Error("Invalid Linux NoCloud allocation");
    if (request.toolDisk) {
      if (
        !this.options.verifyToolDisk ||
        request.template.guestOs !== "windows"
      )
        throw Error("Windows tool disk cache is unavailable");
      await this.options.verifyToolDisk(request.toolDisk.digest);
    }
    if (request.project) {
      if (
        !this.options.verifyToolDisk ||
        request.template.guestOs !== "windows"
      )
        throw Error(
          "Hyper-V project disk requires a Windows guest and a sealed VHDX release",
        );
      await this.assertStorage(request.project.storage);
      await this.options.verifyToolDisk(request.project.disk.base.version);
    }
    const { identity: _, ...spec } = request;
    const specHash = allocationSpecHash(spec, checkout);
    if (
      checkout &&
      (spec.project ||
        spec.template.generation !== 2 ||
        (spec.template.guestOs === "windows" &&
          spec.template.parentDisks?.length !== 1) ||
        (spec.template.guestOs === "linux" && !spec.linuxBootstrap))
    )
      throw Error(
        "Hyper-V checkout requires a single Gen2 system template and managed guest bootstrap",
      );
    let m = await this.load(identity);
    let observed: Observation | undefined;
    if (
      !m &&
      !checkout &&
      this.options.windowsStandby &&
      identity.purpose === "tenant" &&
      spec.template.guestOs === "windows" &&
      spec.template.parentDisks &&
      !spec.toolDisk &&
      !spec.project
    ) {
      const slot = this.standbyFile(identity, spec);
      // The cold path has no slot. When one exists, transfer exactly the
      // manifest still published under the shared per-spec lock.
      if (await this.standbyRecord(slot)) {
        await this.standbyLock(slot, async () => {
          const ready = await this.standbyRecord(slot);
          // A slot without prepared guest evidence remains available to its
          // original operator for withdrawal. New tenants take the cold path.
          const standby = ready === null ? null : manifestSchema.parse(ready);
          if (!standby || !standby.standby?.hostKeyFingerprint) return;
          if (standby.vmId)
            this.options.standbyGuest?.claim(standby.vmId, identity);
          try {
            await rename(slot, this.file(identity));
          } catch (error) {
            if (standby.vmId) this.options.standbyGuest?.close(standby.vmId);
            throw error;
          }
        });
        m = await this.load(identity);
      }
    }
    if (m) {
      this.fence(m, identity);
      if ((m.checkoutOrigin?.requestHash ?? m.specHash) !== specHash)
        throw Error("Hyper-V allocation specification changed");
      if (m.phase === "released" || m.phase === "deleting")
        return this.unknown(identity, "allocation_terminating_or_released");
    }
    if (!m) {
      if (spec.template.parentDisks || spec.linuxBootstrap)
        await this.options.verifyTemplate?.(spec.template);
      const before = await this.observe(
        identity,
        null,
        undefined,
        undefined,
        false,
        spec.engineStorage,
      );
      if (
        before.presence !== "absent" ||
        !before.inventoryComplete ||
        before.directoryPresent
      )
        return this.unknown(identity, "untracked_or_unknown_native_resource");
      if (spec.engineStorage) {
        await (
          this.options.requireStorageCapacity ?? requireEngineStorageCapacity
        )(this.storageRoot(spec.engineStorage), spec.engineStorage.requiredMiB);
      }
      try {
        z.object({ prepared: z.literal(true) })
          .strict()
          .parse(
            await this.command({
              ...this.native(
                identity,
                null,
                "prepare",
                undefined,
                spec.engineStorage,
              ),
              spec,
              ...(checkout ? { checkout } : {}),
            }),
          );
      } catch {
        return this.unknown(identity, "template_or_runtime_not_prepared");
      }
      m = {
        version: 1,
        identity,
        highestControlVersion: identity.controlVersion,
        phase: "importing",
        spec,
        specHash,
        ...(checkout ? { checkout } : {}),
        vmId: null,
      };
      if (await this.claim(m)) {
        try {
          const imported = await this.command(
            this.native(identity, m, "import"),
          );
          if (
            z
              .object({ failedBeforeRegistration: z.literal(true) })
              .strict()
              .safeParse(imported).success
          ) {
            const check = await this.observe(identity, m);
            if (
              check.presence === "absent" &&
              check.inventoryComplete &&
              !check.directoryPresent
            ) {
              m.phase = "released";
              await this.store(m);
              return this.inspection(identity, check, m);
            }
          } else {
            observed = parseNativeObservation(imported);
          }
        } catch {
          return this.unknown(identity, "import_outcome_unknown");
        }
      } else {
        m = await this.load(identity);
        if (!m) return this.unknown(identity, "manifest_race");
        this.fence(m, identity);
        if ((m.checkoutOrigin?.requestHash ?? m.specHash) !== specHash)
          throw Error("Hyper-V allocation specification changed");
      }
    }
    observed ??= await this.observe(identity, m, undefined, attempt, true);
    if (observed.presence !== "present" || !observed.vm)
      return this.unknown(
        identity,
        m.phase === "importing"
          ? "import_outcome_unknown"
          : (observed.reason ?? "native_inspection_unknown"),
      );
    if (!this.owns(identity, m, observed.vm))
      return this.unknown(identity, "native_owner_mismatch");
    if (m.vmId === null) {
      m.vmId = observed.vm.id;
      m.phase = "owned";
      await this.store(m);
    }
    m.identity = identity;
    m.highestControlVersion = identity.controlVersion;
    await this.store(m);
    if (observed.vm.state === "running" && !this.matches(observed.vm, m))
      return this.unknown(identity, "running_configuration_mismatch");
    if (m.standby && observed.vm.state === "running")
      return this.toolVolumeInspection(identity, observed, m, "apply");
    try {
      if (m.standby?.mode === "saved" && observed.vm.state === "other") {
        observed = parseNativeObservation(
          await this.command(this.native(identity, m, "start")),
        );
      } else if (observed.vm.state !== "running") {
        observed = parseNativeObservation(
          await this.command(this.native(identity, m, "configure")),
        );
        if (
          observed.presence !== "present" ||
          !observed.vm ||
          !this.owns(identity, m, observed.vm) ||
          !this.matches(observed.vm, m) ||
          (spec.linuxBootstrap && !observed.vm.linuxHostPublicKey)
        )
          return this.unknown(identity, "configuration_not_confirmed");
        if (
          checkout?.system.source === "version" &&
          !m.checkoutOrigin?.active
        ) {
          if (!prepareAccess)
            throw Error("Hyper-V checkout reauthorization unavailable");
          await prepareAccess({
            request,
            vmId: observed.vm.id,
            workingSystem: win32.join(
              this.directory(identity, m),
              "checkout-disks",
              checkout.system.slotId + ".vhdx",
            ),
            ...(observed.vm.linuxHostPublicKey
              ? { linuxHostPublicKey: observed.vm.linuxHostPublicKey }
              : {}),
          });
        }
        observed = parseNativeObservation(
          await this.command(this.native(identity, m, "start")),
        );
      } else {
        observed = await this.observe(identity, m);
      }
    } catch {
      return this.unknown(identity, "native_command_outcome_unknown");
    }
    if (
      observed.presence !== "present" ||
      !observed.vm ||
      !this.owns(identity, m, observed.vm) ||
      !this.matches(observed.vm, m) ||
      (spec.linuxBootstrap && !observed.vm.linuxHostPublicKey) ||
      observed.vm.state !== "running"
    )
      return this.unknown(identity, "start_not_confirmed");
    return this.toolVolumeInspection(identity, observed, m, "apply");
  }

  private cleanup(
    input: unknown,
    remove: boolean,
    orphanedVmId?: string,
    projectDisposition?: "save" | "discard",
    checkoutReturnOperation?: string,
    checkoutVmId?: string,
  ): Promise<HyperVInspection> {
    const identity = vmAllocationIdentitySchema.parse(input);
    const clean = async () => {
      const m = await this.load(identity);
      const acceptedCheckout =
        m?.retention?.accepted === true &&
        !m.retention.claimedBy &&
        m.retention.request.operationId === checkoutReturnOperation;
      if (checkoutReturnOperation && !acceptedCheckout)
        throw Error(
          "Hyper-V cannot retire a checkout before Storage accepts every disk",
        );
      if (checkoutVmId && m?.vmId !== checkoutVmId)
        throw Error("Hyper-V accepted checkout VM identity changed");
      if (m?.retention && !acceptedCheckout) {
        // checkout.accept already removed the VM. A subsequent journaled
        // destroy may only re-observe that retirement, never repeat removal.
        const { accepted, claimedBy, staged, request } = m.retention;
        if (
          !remove ||
          checkoutReturnOperation !== undefined ||
          m.phase !== "released" ||
          !accepted ||
          claimedBy ||
          !m.vmId ||
          (orphanedVmId !== undefined && orphanedVmId !== m.vmId) ||
          staged?.vmId !== m.vmId.toLowerCase() ||
          !request.captureFence ||
          staged.operationId !== request.captureFence.operationId ||
          !hyperVReturnFenceMatches(request.captureFence, identity) ||
          identity.controlVersion !== m.highestControlVersion ||
          canonical(identity) !== canonical(m.identity)
        )
          return this.unknown(identity, "checkout_return_fenced");
        const retired = await this.observe(identity, m, m.vmId);
        if (
          retired.presence !== "absent" ||
          retired.vm ||
          retired.directoryPresent ||
          !retired.inventoryComplete
        )
          return this.unknown(identity, "absence_not_confirmed");
        return { ...this.inspection(identity, retired, m), absentVmId: m.vmId };
      }
      if (orphanedVmId && m?.vmId !== orphanedVmId)
        return this.unknown(identity, "native_vm_id_changed");
      const before = await this.observe(identity, m, orphanedVmId);
      if (orphanedVmId && before.presence === "present")
        return this.unknown(identity, "native_vm_still_present");
      if (!m)
        return before.presence === "absent" &&
          !before.directoryPresent &&
          before.inventoryComplete
          ? this.inspection(identity, before, null)
          : this.unknown(identity, "manifest_missing");
      this.fence(m, identity, acceptedCheckout);
      this.provisionInspection?.close(this.owner(identity));
      if (m.vmId) this.options.standbyGuest?.close(m.vmId);
      if (
        m.phase === "released" &&
        before.presence === "absent" &&
        !before.directoryPresent &&
        before.inventoryComplete
      )
        return this.inspection(identity, before, m);
      // A marked preparation with a closed native process lock never reached
      // Import-VM. Revoke/stop can reclaim these files without a journaled VM.
      const discardingPreparation = m.phase === "deleting" && m.vmId === null;
      if (
        discardingPreparation &&
        before.presence === "absent" &&
        !before.directoryPresent &&
        before.inventoryComplete
      ) {
        m.phase = "released";
        await this.store(m);
        return this.inspection(identity, before, m);
      }
      const abandonedPreparation =
        (m.phase === "importing" || discardingPreparation) &&
        m.vmId === null &&
        before.presence === "unknown" &&
        before.inventoryComplete &&
        before.directoryPresent &&
        before.reason === "import_preparation_abandoned";
      if (discardingPreparation && !abandonedPreparation)
        return this.unknown(identity, "import_preparation_cleanup_unconfirmed");
      if (before.presence === "present" && before.vm) {
        if (!this.owns(identity, m, before.vm))
          return this.unknown(identity, "native_owner_mismatch");
        m.vmId = before.vm.id;
      } else if (m.phase === "importing" && !abandonedPreparation)
        return this.unknown(identity, "import_outcome_unknown");
      else if (
        !before.inventoryComplete ||
        !(
          before.presence === "absent" ||
          before.reason === "owned_files_remain" ||
          abandonedPreparation
        )
      )
        return this.unknown(
          identity,
          before.reason ?? "native_inspection_unknown",
        );
      m.identity = identity;
      m.highestControlVersion = identity.controlVersion;
      const deleteFiles = remove || abandonedPreparation;
      if (m.spec.project) await this.assertStorage(m.spec.project.storage);
      if (deleteFiles) m.phase = "deleting";
      await this.store(m);
      try {
        await this.command({
          ...this.native(
            identity,
            m,
            deleteFiles ? "remove" : "stop",
            orphanedVmId,
          ),
          ...(projectDisposition ? { projectDisposition } : {}),
          ...(acceptedCheckout ? { checkoutStorageAccepted: true } : {}),
          ...(m.bootstrapReceipt?.projectVolumeId
            ? { projectGuestReady: true }
            : {}),
          ...(orphanedVmId || abandonedPreparation
            ? { orphanedFilesOnly: true }
            : {}),
        });
      } catch {
        return this.unknown(identity, "cleanup_outcome_unknown");
      }
      const after = await this.observe(identity, m, orphanedVmId);
      if (deleteFiles) {
        if (
          after.presence !== "absent" ||
          after.directoryPresent ||
          !after.inventoryComplete
        )
          return this.unknown(identity, "owned_resource_or_files_remain");
        m.phase = "released";
        await this.store(m);
      } else if (after.presence === "present" && after.vm?.state !== "stopped")
        return this.unknown(identity, "stop_not_confirmed");
      return this.inspection(identity, after, m);
    };
    return this.lock(identity, () =>
      checkoutReturnOperation
        ? this.standbyLock(this.file(identity) + ".checkout", clean)
        : clean(),
    );
  }
  private matches(vm: HyperVNativeVm, m: Manifest) {
    const { spec, checkout } = m;
    const retainedWindows = this.retainedWindows(m);
    return (
      ((!spec.template.parentDisks && !checkout) ||
        vm.templateParentsVerified === true) &&
      canonical(vm.toolDisk ?? null) ===
        canonical(
          spec.toolDisk?.mode === "differencing" ? spec.toolDisk : null,
        ) &&
      vm.projectVolumeId === spec.project?.disk.base.volumeId &&
      vm.cpus === spec.resources.cpus &&
      vm.memoryMiB === spec.resources.memoryMiB &&
      !vm.dynamicMemory &&
      vm.generation === spec.template.generation &&
      vm.dynamicMac &&
      vm.switchNames.length === 1 &&
      ((retainedWindows && vm.switchNames[0] === "") ||
        (vm.switchNames[0] === spec.switchName &&
          (!retainedWindows || m.bootstrapReceipt !== undefined)))
    );
  }
  private owns(
    identity: VmAllocationIdentity,
    m: Manifest,
    vm: HyperVNativeVm,
  ) {
    const command = this.native(identity, m, "inspect");
    return (
      vm.owner === command.owner &&
      (m.vmId === null || vm.id === m.vmId) &&
      win32.normalize(vm.directory).toLowerCase() ===
        command.directory.toLowerCase() &&
      [vm.configurationPath, ...vm.diskPaths].every((path) =>
        inside(command.directory, path),
      )
    );
  }
  private inspection(
    identity: VmAllocationIdentity,
    o: Observation,
    m: Manifest | null,
  ): HyperVInspection {
    if (
      o.presence === "present" &&
      (!m || !o.vm || !this.owns(identity, m, o.vm))
    )
      return this.unknown(identity, "native_owner_mismatch");
    if (
      o.vm?.state === "running" &&
      (m?.spec.template.parentDisks || m?.checkout) &&
      identity.operationId === m.identity.operationId &&
      o.vm.templateParentsVerified !== true
    )
      return this.unknown(identity, "template_parent_chain_unconfirmed");
    if (
      o.vm?.state === "running" &&
      m?.standby?.hostKeyFingerprint &&
      m.bootstrapState === "applied" &&
      canonical(m.identity) === canonical(identity) &&
      !this.matches(o.vm, m)
    )
      return this.unknown(identity, "standby_configuration_changed");
    if (m?.phase === "importing" && o.presence === "absent")
      return this.unknown(identity, "import_outcome_unknown");
    if (o.presence === "absent" && (o.directoryPresent || !o.inventoryComplete))
      return this.unknown(identity, "absence_not_confirmed");
    return {
      identity,
      presence: o.presence,
      inventoryComplete: o.inventoryComplete,
      bootstrapStatus:
        o.presence === "present"
          ? (m?.bootstrapState ?? "not_implemented")
          : "not_implemented",
      ...(o.presence === "present" &&
      m?.bootstrapState === "applied" &&
      m.bootstrapReceipt
        ? { bootstrapReceipt: m.bootstrapReceipt }
        : {}),
      ...(o.reason ? { reason: o.reason } : {}),
      ...(o.vm ? { vm: o.vm } : {}),
      ...(m
        ? {
            requestedEnvironment: {
              guestOs: m.spec.template.guestOs,
              architecture: m.spec.template.architecture,
            },
          }
        : {}),
    };
  }
  private unknown(
    identity: VmAllocationIdentity,
    reason: string,
  ): HyperVInspection {
    return {
      identity,
      presence: "unknown",
      inventoryComplete: false,
      reason,
      bootstrapStatus: "not_implemented",
    };
  }
  private owner(identity: VmAllocationIdentity) {
    return allocationKey(identity);
  }
  private get toolCache(): string {
    return win32.join(
      win32.dirname(this.options.manifestDirectory),
      "tool-disks",
    );
  }
  private storageRoot(storage: Spec["engineStorage"]): string {
    return storage?.backingId ? win32.normalize(storage.path) : this.workRoot;
  }
  private async assertStorage(
    storage: Pick<
      NonNullable<Spec["engineStorage"]>,
      "kind" | "path" | "backingId"
    >,
  ): Promise<void> {
    if (storage.backingId) {
      const actual = await this.options.storageAt?.(storage.path);
      if (
        actual?.backingId !== storage.backingId ||
        actual.kind !== storage.kind
      )
        throw new Error("engine_storage_backing_changed");
    } else if (
      win32.normalize(storage.path).toLowerCase() !==
      this.workRoot.toLowerCase()
    ) {
      throw new Error("engine_storage_root_changed");
    }
  }
  private directory(
    identity: VmAllocationIdentity,
    m: Manifest | null = null,
    storage = m?.spec.engineStorage,
  ) {
    return win32.join(
      this.storageRoot(storage),
      m?.checkoutOrigin?.directoryKey ??
        m?.standby?.key ??
        this.owner(identity),
    );
  }
  private file(identity: VmAllocationIdentity) {
    return join(this.options.manifestDirectory, this.owner(identity) + ".json");
  }
  private native(
    identity: VmAllocationIdentity,
    m: Manifest | null,
    action: HyperVNativeCommand["action"],
    expectedVmId?: string,
    storage = m?.spec.engineStorage,
  ): HyperVNativeCommand {
    const directoryKey =
      m?.checkoutOrigin?.directoryKey ??
      m?.standby?.key ??
      this.owner(identity);
    const specHash = m?.checkoutOrigin?.ownerSpecHash ?? m?.specHash ?? "";
    return {
      action,
      projectRuntime: identity.runtimeIdentityId,
      toolCache: this.toolCache,
      directory: this.directory(identity, m, storage),
      owner: "hitchlet/v1/" + directoryKey + (m ? "/" + specHash : ""),
      specHash,
      vmId: expectedVmId ?? m?.vmId ?? null,
      ...(expectedVmId || (m?.phase === "deleting" && m.vmId === null)
        ? { verifyOwnedAbsence: true }
        : {}),
      ...(m?.spec.template.guestOs === "linux"
        ? { readGuestIdentity: true }
        : {}),
      ...(this.options.windowsFirstBoot &&
      m?.spec.template.guestOs === "windows" &&
      m.spec.template.parentDisks &&
      m.checkout?.system.source !== "version"
        ? { windowsFirstBoot: true }
        : {}),
      ...(m ? { spec: m.spec } : {}),
      ...(m?.checkout ? { checkout: m.checkout } : {}),
      ...(m && this.retainedWindows(m) && m.bootstrapReceipt
        ? { checkoutNetworkAuthorized: true }
        : {}),
      ...(m?.checkoutOrigin
        ? {
            checkoutCustody: this.owner(identity),
            ...(m.bootstrapReceipt && m.spec.linuxBootstrap
              ? { checkoutHostPublicKey: m.bootstrapReceipt.hostPublicKey }
              : {}),
          }
        : {}),
    };
  }
  private async observe(
    identity: VmAllocationIdentity,
    m: Manifest | null,
    expectedVmId?: string,
    attempt?: HyperVProvisionAttempt,
    beginAttempt = false,
    storage = m?.spec.engineStorage,
  ): Promise<Observation> {
    try {
      if (storage) await this.assertStorage(storage);
      const native = this.native(identity, m, "inspect", expectedVmId, storage);
      const provisionInspection = this.provisionInspection;
      const mayReuse =
        provisionInspection &&
        attempt &&
        identity.purpose === "tenant" &&
        m?.standby?.hostKeyFingerprint &&
        m.vmId &&
        m.phase === "owned" &&
        canonical(m.identity) === canonical(identity);
      const inspect: HyperVNativeRunner = mayReuse
        ? async (request, timeout) => {
            const budget = AbortSignal.timeout(timeout);
            const caller = currentCommandSignal();
            const signal = AbortSignal.any([
              budget,
              ...(caller ? [caller] : []),
              ...(attempt.signal ? [attempt.signal] : []),
            ]);
            signal.throwIfAborted();
            const started = performance.now();
            try {
              const pending = provisionInspection.read(
                this.owner(identity),
                inspectionScope(identity, attempt),
                request,
                signal,
                beginAttempt,
              );
              if (pending)
                return await measureHyperV(
                  "native.inspect.process",
                  request.vmId ?? request.owner,
                  async () => observationSchema.parse(await pending),
                );
            } catch {
              // Accelerator startup or transport failed. Re-read using the
              // existing one-shot path within the original read budget.
              this.closeProvisionInspection(identity, attempt);
            }
            signal.throwIfAborted();
            const remaining = Math.floor(
              timeout - (performance.now() - started),
            );
            if (remaining < 1) throw Error("Hyper-V command deadline reached");
            const result = await withCommandDeadline(
              Date.now() + remaining,
              () => this.run(request, remaining),
              signal,
            );
            signal.throwIfAborted();
            return result;
          }
        : this.run;
      return parseNativeObservation(await this.command(native, inspect));
    } catch {
      return {
        presence: "unknown",
        inventoryComplete: false,
        directoryPresent: false,
        reason: "native_inspection_unknown",
      };
    }
  }
  private closeProvisionInspection(
    identity: VmAllocationIdentity,
    attempt: HyperVProvisionAttempt,
  ): void {
    this.provisionInspection?.close(
      this.owner(identity),
      inspectionScope(identity, attempt),
    );
  }
  private async finishUnusableInspection(
    identity: VmAllocationIdentity,
    attempt: HyperVProvisionAttempt | undefined,
    work: Promise<HyperVInspection>,
    keep: (result: HyperVInspection) => boolean,
  ): Promise<HyperVInspection> {
    let retained = false;
    try {
      const result = await work;
      retained = keep(result);
      return result;
    } finally {
      if (attempt && !retained)
        this.closeProvisionInspection(identity, attempt);
    }
  }
  private fence(m: Manifest, i: VmAllocationIdentity, returning = false) {
    if (
      canonical(vmAllocationOwnerTuple(m.identity)) !==
      canonical(vmAllocationOwnerTuple(i))
    )
      throw Error("Hyper-V allocation owner mismatch");
    if (i.controlVersion < m.highestControlVersion)
      throw Error("Hyper-V stale control version");
    if (
      (m.retention || (m.checkoutOrigin && !m.checkoutOrigin.active)) &&
      !returning
    )
      throw Error("Hyper-V checkout return or restore fenced");
  }
  /** The physical VM and protected credential stay in their original directory.
   * Only its unique manifest may be transferred to one new allocation. */
  windowsCredential(identity: VmAllocationIdentity): string {
    const manifest = manifestSchema.parse(
      JSON.parse(readFileSync(this.file(identity), "utf8")),
    );
    this.fence(manifest, identity);
    return win32.join(
      this.directory(identity, manifest),
      ".hitchlet-guest.xml",
    );
  }

  /** Looks up the original standby owner's credential after a tenant transfer. */
  windowsStandbyCredential(request: HyperVRequest): string {
    return windowsAllocationCredential(
      this.storageRoot(request.engineStorage),
      request.identity,
    );
  }

  private standbyFile(identity: VmAllocationIdentity, spec: Spec) {
    return join(
      this.options.manifestDirectory,
      "standby-" +
        sha([
          identity.installationId,
          identity.runtimeIdentityId,
          identity.connectionRevisionId,
          spec,
        ]) +
        ".json",
    );
  }

  private async standbyRecord(path: string) {
    try {
      return JSON.parse(await readFile(path, "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private standbyLock<T>(slot: string, work: () => Promise<T>, wait = true) {
    return (this.options.standbyLock ?? withHyperVStandbyLock)(
      slot + ".lock",
      work,
      wait,
    );
  }

  /** The compare and transfer use the same per-spec lock as publication.
   * Withdrawal may only take the exact original, still-unclaimed slot. */
  async discardStandby(raw: unknown) {
    const { identity, ...spec } = hyperVRequestSchema.parse(raw);
    if (identity.purpose !== "infrastructure")
      throw Error("Not a standby owner");
    const slot = this.standbyFile(identity, spec);
    await mkdir(this.options.manifestDirectory, {
      recursive: true,
      mode: 0o700,
    });
    return this.standbyLock(
      slot + ".prepare",
      async () => {
        await this.standbyLock(slot, async () => {
          const ready = await this.standbyRecord(slot);
          if (ready) {
            const m = manifestSchema.parse(ready);
            if (
              this.owner(m.identity) === this.owner(identity) &&
              m.standby?.key === this.owner(identity)
            ) {
              await rename(slot, this.file(identity));
            }
          }
          if (!(await this.load(identity)))
            throw Error("Standby absent or already claimed");
        });
        const result = await this.destroy({
          ...identity,
          controlVersion: identity.controlVersion + 1,
          operationId: randomUUID(),
        });
        if (result.presence !== "absent" || !result.inventoryComplete)
          throw Error("Standby cleanup incomplete");
        const pending = await this.standbyRecord(slot + ".preparing");
        if (
          pending &&
          this.owner(vmAllocationIdentitySchema.parse(pending)) ===
            this.owner(identity)
        )
          await rm(slot + ".preparing");
        return result;
      },
      false,
    );
  }

  /** Keep the long native setup outside the short claim/publication transaction.
   * The preparation lock disappears on exit; its identity is durable until
   * the exact native allocation has been transferred or reclaimed. */
  async prepareStandby(raw: unknown, mode: "running" | "saved") {
    const request = hyperVRequestSchema.parse(raw);
    const { identity, ...spec } = request;
    if (
      !this.options.windowsStandby ||
      !this.options.windowsFirstBoot ||
      identity.purpose !== "infrastructure" ||
      spec.template.guestOs !== "windows" ||
      !spec.template.parentDisks ||
      spec.toolDisk ||
      spec.project ||
      spec.linuxBootstrap
    )
      throw Error("Windows standby is unavailable for this request");
    const slot = this.standbyFile(identity, spec);
    await mkdir(this.options.manifestDirectory, {
      recursive: true,
      mode: 0o700,
    });
    return this.standbyLock(
      slot + ".prepare",
      async () => {
        await this.standbyLock(slot, async () => {
          if (await this.standbyRecord(slot))
            throw Error("An equivalent Windows standby already exists");
          const pending = await this.standbyRecord(slot + ".preparing");
          if (pending) {
            const previous = vmAllocationIdentitySchema.parse(pending);
            const manifest = await this.load(previous);
            if (manifest && manifest.phase !== "released")
              throw Error(
                "Reclaim the previous Windows standby before preparing another",
              );
            await rm(slot + ".preparing");
          }
          await this.writeRecord(slot + ".preparing", identity);
        });
        return this.lock(identity, async () => {
          const view = await this.reconcileOwned(request);
          const m = await this.load(identity);
          if (
            !m ||
            m.phase !== "owned" ||
            !view.vm ||
            view.vm.state !== "running" ||
            m.bootstrapRequest ||
            m.interactive ||
            m.consoleCommands
          )
            throw Error("Windows standby must be an unused, running VM");
          const vmId = view.vm.id;
          const guest =
            mode === "running" ? this.options.standbyGuest : undefined;
          const releaseNative =
            guest && this.primeStandbyInspection(identity, m);
          try {
            const prepared = windowsStandbyPreparedSchema.parse(
              await this.command(
                {
                  ...this.native(identity, m, "standby"),
                  ...(mode === "saved" ? { saveStandby: true } : {}),
                },
                guest?.prepare,
              ),
            );
            m.standby = {
              key: this.owner(identity),
              mode,
              hostKeyFingerprint: prepared.hostKeyFingerprint,
            };
            await this.store(m);
            await this.standbyLock(slot, async () => {
              if (await this.standbyRecord(slot))
                throw Error("Windows standby changed during preparation");
              await rename(this.file(identity), slot);
              guest?.published(vmId, slot, releaseNative);
              await rm(slot + ".preparing");
            });
          } catch (error) {
            releaseNative?.();
            guest?.close(vmId);
            throw error;
          }
          return view.vm.id;
        });
      },
      false,
    );
  }

  private primeStandbyInspection(
    identity: VmAllocationIdentity,
    manifest: Manifest,
  ): (() => void) | undefined {
    const inspection = this.provisionInspection;
    if (!inspection) return undefined;
    const timeout = Math.min(
      nativeReadBudgetMs,
      (currentCommandDeadlineMs() ?? Infinity) - Date.now(),
    );
    if (timeout < 1) return undefined;
    const signals = [AbortSignal.timeout(Math.floor(timeout))];
    if (this.options.shutdownSignal) signals.push(this.options.shutdownSignal);
    const caller = currentCommandSignal();
    if (caller) signals.push(caller);
    try {
      return inspection.primeStandby(
        this.native(identity, manifest, "inspect"),
        AbortSignal.any(signals),
      );
    } catch {
      // Native warmup is optional. Preparation and claim use their normal path.
      return undefined;
    }
  }

  private async load(identity: VmAllocationIdentity): Promise<Manifest | null> {
    try {
      const m = manifestSchema.parse(
        JSON.parse(await readFile(this.file(identity), "utf8")),
      );
      if (m.specHash !== allocationSpecHash(m.spec, m.checkout))
        throw Error("Hyper-V manifest specification hash mismatch");
      if (
        m.standby &&
        m.phase === "owned" &&
        !m.bootstrapRequest &&
        !m.interactive &&
        !m.consoleCommands &&
        m.identity.purpose === "infrastructure" &&
        identity.purpose === "tenant" &&
        m.standby.key === this.owner(m.identity) &&
        this.standbyFile(m.identity, m.spec) ===
          this.standbyFile(identity, m.spec)
      ) {
        // A crash immediately after the atomic rename is recovered by the same owner.
        m.identity = identity;
        m.highestControlVersion = identity.controlVersion;
        await this.store(m);
      }
      if (
        canonical(vmAllocationOwnerTuple(m.identity)) !==
        canonical(vmAllocationOwnerTuple(identity))
      )
        throw Error("Hyper-V allocation owner mismatch");
      return m;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  private async claim(m: Manifest) {
    await mkdir(this.options.manifestDirectory, {
      recursive: true,
      mode: 0o700,
    });
    let file;
    try {
      file = await open(this.file(m.identity), "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
    try {
      await file.writeFile(JSON.stringify(m));
      await file.sync();
    } finally {
      await file.close();
    }
    return true;
  }
  private async store(m: Manifest) {
    return this.writeRecord(this.file(m.identity), m);
  }
  private async writeRecord(path: string, value: unknown) {
    const tmp = path + "." + randomUUID() + ".tmp";
    const file = await open(tmp, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  }
  private async command(command: HyperVNativeCommand, run = this.run) {
    const actionBudgetMs =
      command.action === "standby" ||
      command.action === "import" ||
      command.action === "retain-checkout" ||
      command.action === "resume-checkout" ||
      command.action === "mount-checkout" ||
      command.action === "checkout-seed" ||
      command.action === "connect-checkout" ||
      (command.action === "prepare" && command.checkout) ||
      (command.action === "configure" &&
        (command.checkout ||
          command.spec?.template.parentDisks ||
          command.spec?.toolDisk)) ||
      command.action === "remove" ||
      command.action === "shutdown"
        ? Infinity
        : nativeReadBudgetMs;
    const timeout = Math.floor(
      Math.min(
        actionBudgetMs,
        (currentCommandDeadlineMs() ?? Infinity) - Date.now(),
      ),
    );
    if (timeout <= 0) throw Error("Hyper-V command deadline reached");
    return measureHyperV(
      "native." + command.action,
      command.vmId ?? command.owner,
      () => run(command, Number.isFinite(timeout) ? timeout : 0),
    );
  }
  private lock<T>(
    identity: VmAllocationIdentity,
    work: () => Promise<T>,
  ): Promise<T> {
    const key = this.owner(identity),
      prior = this.locks.get(key) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(work);
    this.locks.set(key, next);
    void next
      .finally(() => {
        if (this.locks.get(key) === next) this.locks.delete(key);
      })
      .catch(() => {});
    return next;
  }
}

function bootstrapMatches(
  receipt: HyperVGuestBootstrapReceipt,
  request: HyperVGuestBootstrapRequest,
): boolean {
  return (
    canonical(receipt.identity) === canonical(request.identity) &&
    receipt.projectVolumeId === request.projectVolumeId &&
    canonical(receipt.toolDisk ?? null) ===
      canonical(request.toolDisk ?? null) &&
    receipt.vmId === request.vmId &&
    receipt.nonce === request.nonce &&
    receipt.account === request.account &&
    receipt.guestOs === request.guestOs &&
    receipt.architecture === request.architecture &&
    receipt.clientPublicKeyFingerprint === request.clientPublicKeyFingerprint &&
    hyperVPublicKeyFingerprint(receipt.hostPublicKey) ===
      receipt.hostKeyFingerprint
  );
}

function inside(root: string, path: string) {
  const relative = win32.relative(root, path);
  return (
    relative !== "" && !relative.startsWith("..") && !win32.isAbsolute(relative)
  );
}

/** Fixed script + structured stdin. Does not request elevation or configure the host. */
export function runHyperVNative(
  request: HyperVNativeCommand | HyperVCheckoutSourceQuery,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (process.platform !== "win32")
    return Promise.reject(Error("Hyper-V native commands require Windows"));
  return new Promise((resolve, reject) => {
    const child = execFile(
      windowsPowerShell(),
      hyperVPowerShellProgram(new URL("./hyperv-local.ps1", import.meta.url)),
      {
        timeout: timeoutMs,
        ...(signal && { signal }),
        maxBuffer: request.action === "console" ? 3 * 1024 * 1024 : 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(Error("Hyper-V native command failed or timed out"));
          return;
        }
        try {
          resolve(JSON.parse(stdout.replace(/^\uFEFF/, "")));
        } catch {
          reject(Error("Hyper-V native response is invalid"));
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(request));
  });
}
