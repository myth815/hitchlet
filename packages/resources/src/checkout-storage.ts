import { randomUUID } from "node:crypto";
import {
  CheckoutDiskSetSchema, RetentionIntentSchema, SaveReceiptSchema,
  StorageVersionViewSchema, type CheckoutDiskSet, type RetentionIntent,
  type SaveReceipt, type StorageVersionView, type CheckoutView, type HostOs,
  type ResourceKind, type StorageDiskSlot,
} from "@hitchlet/contracts";
import {
  CapturePlanSchema, StoppedCheckoutProofSchema, matchesCapturePlan,
  type CapturePlan, type CheckoutOperationFence, type StoppedCheckoutProof,
  type NativeCheckpointRef, type RegistryObjectRef, RegistryObjectRefSchema,type DockerBlankSeedWitness,
} from "@hitchlet/contracts/internal";

/** Storage failures are translated at the owning application boundary. */
export class CheckoutStorageError extends Error {
  constructor(readonly code: "not_found" | "conflict" | "storage_unavailable" | "storage_limit" | "storage_content_unsupported" | "storage_range_unsupported" | "storage_range_not_satisfiable", message: string = code, readonly totalBytes?:number) {
    super(message);
    this.name = "CheckoutStorageError";
  }
}

export interface SystemPlatform {
  readonly kind: ResourceKind;
  readonly os: HostOs;
  readonly architecture: "amd64" | "arm64";
}

/** Immutable metadata; replica location and protected generations remain internal. */
export interface StoredDiskVersion {
  readonly view: StorageVersionView;
  readonly platform?: SystemPlatform;
  readonly digests: readonly string[];
  readonly chargedBytes: number;
}

/** Verified local recorder must bind the receipt evidence to a protected copy. */
export interface LocalCapturedReplica {
  readonly replicaId: string;
  readonly evidenceId: string;
  readonly locationRef: string;
  readonly runtimeIdentityId?: string;
  readonly nodeId?: string;
  /** Actual verified retained bytes when provided by the local persistence owner. */
  readonly retainedBytes?: number;
  readonly roots: readonly RegistryObjectRef[];
  readonly releaseAuthority?:StorageReleaseAuthority;
  readonly blankSeed?:DockerBlankSeedWitness;
}
export interface NativeCheckpointStorage {
  readonly replicaId:string;
  readonly locationRef:string;
  readonly chargedBytes:number;
}
/** Captured from the authenticated Runtime return, never supplied by a consumer. */
export interface StorageReleaseAuthority {
  readonly backendKind:string; readonly nodeId:string; readonly nativeRuntimeNamespaceId:string;
  readonly identity:{readonly installationId:string;readonly runtimeIdentityId:string;readonly connectionRevisionId:string;
    readonly allocationId:string;readonly generation:number;readonly operationId:string;readonly controlVersion:number;readonly purpose:"tenant"};
  readonly saveFence:CheckoutOperationFence;
}
/** Grant is delivered only by the authenticated Storage-owned Runtime port. It is data,
 * not a consumer credential, and must never authorize tenant commands. */
export interface StorageReclaimGrant {
 readonly grantId:string; readonly ownerId:string; readonly claimId:string;
 readonly target:{readonly kind:"version"|"checkpoint";readonly id:string};
 readonly replicaId:string; readonly locationRef:string;
 readonly origin:StorageReleaseAuthority;
}
export type StorageReclaimOutcome =
 | {readonly kind:"absent";readonly grant:StorageReclaimGrant;readonly evidenceId:string}
 | {readonly kind:"unsupported"|"unknown"};
export function validStorageReleaseAuthority(authority:StorageReleaseAuthority,proof:StoppedCheckoutProof,runtimeIdentityId?:string,nodeId?:string):boolean {
  const {identity,saveFence}=authority;
  return !!authority.backendKind&&!!authority.nodeId&&!!authority.nativeRuntimeNamespaceId&&!!identity.installationId&&
    !!identity.runtimeIdentityId&&!!identity.connectionRevisionId&&!!identity.operationId&&identity.purpose==="tenant"&&
    identity.allocationId===proof.fence.allocationId&&identity.generation===proof.fence.generation&&
    Number.isSafeInteger(identity.controlVersion)&&identity.controlVersion>=proof.fence.controlVersion&&
    saveFence.operationId===proof.fence.operationId&&saveFence.ticketId===proof.fence.ticketId&&
    saveFence.leaseId===proof.fence.leaseId&&saveFence.allocationId===proof.fence.allocationId&&
    saveFence.generation===proof.fence.generation&&saveFence.controlVersion===proof.fence.controlVersion&&
    (!runtimeIdentityId||identity.runtimeIdentityId===runtimeIdentityId)&&(!nodeId||authority.nodeId===nodeId);
}
export interface NativeCaptureLocation {
  readonly runtimeIdentityId: string;
  readonly checkpointStorage?: NativeCheckpointStorage;
  readonly releaseAuthority?:StorageReleaseAuthority;
}
export interface CapturePublication {
  readonly versions: readonly StoredDiskVersion[];
  readonly replicas: readonly LocalCapturedReplica[];
  readonly receipt: SaveReceipt;
  readonly checkout?: CheckoutView;
  readonly checkpoint?: NativeCheckpointRef & NativeCaptureLocation & {readonly checkpointStorage:NativeCheckpointStorage};
}

const slotKey = (slot: StorageDiskSlot): string =>
  slot.kind === "system" ? "system" : slot.slotId;

/** Freeze the exact selected targets before a Runtime capture can start. */
export function planStorageCapture(
  disks: CheckoutDiskSet, intent: RetentionIntent, fence: CheckoutOperationFence,
  retainExecution: boolean, checkoutId?: string, makeId: () => string = randomUUID,
): CapturePlan | undefined {
  const checked = CheckoutDiskSetSchema.parse(disks);
  const policy = RetentionIntentSchema.parse(intent);
  if (policy.mode === "discard") {
    if (retainExecution || checkoutId) throw new CheckoutStorageError("conflict");
    return undefined;
  }
  if (policy.mode !== "checkout" && (retainExecution || checkoutId)) throw new CheckoutStorageError("conflict");
  const all = policy.mode === "checkout";
  const selected = new Set(all ? checked.workspaces.map(x => x.slotId) : policy.workspaceSlotIds);
  const targets: CapturePlan["targets"] = [];
  if (all || policy.system) targets.push({slot:{kind:"system"},parentVersionId:checked.systemVersionId,replicaId:makeId()});
  for (const item of checked.workspaces) if (selected.delete(item.slotId))
    targets.push({slot:{kind:"workspace",slotId:item.slotId},parentVersionId:item.versionId,replicaId:makeId()});
  if (selected.size) throw new CheckoutStorageError("conflict", "retention_slot_not_in_checkout");
  return CapturePlanSchema.parse({fence,targets,retainExecution,...(all && {checkoutId:checkoutId ?? makeId()})});
}

/** Validate the actual protected per-slot receipts before exposing a retained version or Checkout. */
export function publishStorageCapture(
  planInput: CapturePlan, proofInput: StoppedCheckoutProof, parents: ReadonlyMap<string, StoredDiskVersion>,
  replicas: readonly LocalCapturedReplica[], savedAt: string, native?: NativeCaptureLocation,
  makeId: () => string = randomUUID,
): CapturePublication {
  const plan = CapturePlanSchema.parse(planInput);
  const proof = StoppedCheckoutProofSchema.parse(proofInput);
  if (!matchesCapturePlan(plan, proof) || replicas.length !== proof.disks.length)
    throw new CheckoutStorageError("conflict", "capture_proof_mismatch");
  const protectedReplicas = new Map(replicas.map(x => [x.replicaId,x]));
  if (protectedReplicas.size !== replicas.length) throw new CheckoutStorageError("conflict");
  const checkpointStorage=native?.checkpointStorage;
  if (proof.nativeCheckpoint && (!native?.runtimeIdentityId || !checkpointStorage ||
      checkpointStorage.replicaId!==proof.nativeCheckpoint.checkpointId || !checkpointStorage.locationRef ||
      !Number.isSafeInteger(checkpointStorage.chargedBytes) || checkpointStorage.chargedBytes<0 ||
      replicas.some(r=>r.replicaId===checkpointStorage.replicaId || r.locationRef===checkpointStorage.locationRef)))
    throw new CheckoutStorageError("conflict","checkpoint_storage_mismatch");
  if (native?.releaseAuthority && !validStorageReleaseAuthority(native.releaseAuthority,proof,native.runtimeIdentityId))
    throw new CheckoutStorageError("conflict","checkpoint_release_authority_mismatch");
  if (replicas.some(r=>r.releaseAuthority&&!validStorageReleaseAuthority(r.releaseAuthority,proof,r.runtimeIdentityId,r.nodeId)))
    throw new CheckoutStorageError("conflict","replica_release_authority_mismatch");
  if (!proof.nativeCheckpoint && checkpointStorage)throw new CheckoutStorageError("conflict","unexpected_checkpoint_storage");
  const versions: StoredDiskVersion[] = [];
  let system: {versionId:string;receiptId:string} | null = null;
  const workspaces: {slotId:string;name:string;versionId:string;receiptId:string}[] = [];
  for (const target of plan.targets) {
    const disk = proof.disks.find(x => slotKey(x.slot) === slotKey(target.slot))!;
    const parent = parents.get(target.parentVersionId);
    const replica = protectedReplicas.get(target.replicaId);
    const original = parent?.view;
    if (!parent || !original || !replica || !replica.locationRef || replica.evidenceId !== disk.evidenceId ||
      original.kind !== target.slot.kind ||
      (target.slot.kind === "workspace" && (original.kind !== "workspace" || original.slotId !== target.slot.slotId)))
      throw new CheckoutStorageError("conflict","capture_slot_or_replica_mismatch");
    for(const root of replica.roots)RegistryObjectRefSchema.parse(root);
    const charged=replica.retainedBytes??disk.logicalBytes;
    if(!Number.isSafeInteger(charged)||charged<0)throw new CheckoutStorageError("conflict","invalid_retained_bytes");
    const fields = {versionId:makeId(),parentVersionIds:[original.versionId],logicalBytes:disk.logicalBytes,createdAt:savedAt};
    const view = StorageVersionViewSchema.parse(original.kind === "system"
      ? {...fields,kind:"system",imageVersionId:original.imageVersionId}
      : {...fields,kind:"workspace",slotId:original.slotId,name:original.name});
    if (view.kind === "system") {
      if (!parent.platform) throw new CheckoutStorageError("conflict","system_platform_missing");
      system={versionId:view.versionId,receiptId:makeId()};
    } else workspaces.push({slotId:view.slotId,name:view.name,versionId:view.versionId,receiptId:makeId()});
    versions.push({view,...(parent.platform && {platform:parent.platform}),digests:[...new Set([...parent.digests,...(replica.roots.length?replica.roots.map(x=>x.digest):["local:"+replica.replicaId])])],chargedBytes:charged});
  }
  const common = {operationId:plan.fence.operationId,stopPointId:proof.stopPointId,savedAt};
  if (!plan.checkoutId) return {versions,replicas,receipt:SaveReceiptSchema.parse({...common,kind:"versions",system,workspaces})};
  if (!system) throw new CheckoutStorageError("conflict");
  const execution = !plan.retainExecution ? {state:"not_requested"} : proof.nativeCheckpoint
    ? {state:"retained",checkpointId:proof.nativeCheckpoint.checkpointId}
    : {state:"unavailable",reason:"checkpoint_missing"};
  const receipt=SaveReceiptSchema.parse({...common,kind:"checkout",checkoutId:plan.checkoutId,system,workspaces,execution});
  const checkout: CheckoutView={checkoutId:plan.checkoutId,stopPointId:proof.stopPointId,savedAt,systemVersionId:system.versionId,
    workspaces:workspaces.map(({slotId,name,versionId})=>({slotId,name,versionId}))};
  return {versions,replicas,receipt,checkout,...(proof.nativeCheckpoint && native && checkpointStorage && {checkpoint:{...proof.nativeCheckpoint,...native,checkpointStorage}})};
}
