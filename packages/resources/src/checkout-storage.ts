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
export class CheckoutStorageError extends Error
{
  /**
   * Constructs the stable storage failure and optional byte-range evidence.
   * @param code - Stable storage failure classification.
   * @param message - Consumer-safe failure detail.
   * @param totalBytes - Actual total bytes for an unsatisfiable range.
   */
  public constructor(readonly code: "not_found" | "conflict" | "storage_unavailable" | "storage_limit" | "storage_content_unsupported" | "storage_range_unsupported" | "storage_range_not_satisfiable", message: string = code, readonly totalBytes?:number)
  {
    super(message);
    this.name = "CheckoutStorageError";
  }
}

/** Immutable platform identity of a retained system version. */
export interface SystemPlatform
{
  /** Distinguishes the exact kind of resource, target, receipt or outcome represented at this boundary. */
  readonly kind: ResourceKind;
  /** Guest operating-system identity. */
  readonly os: HostOs;
  /** Guest CPU architecture. */
  readonly architecture: "amd64" | "arm64";
}

/** Immutable metadata; replica location and protected generations remain internal. */
export interface StoredDiskVersion
{
  /** Consumer-visible version metadata. */
  readonly view: StorageVersionView;
  /** System platform needed to select a compatible restore provider. */
  readonly platform?: SystemPlatform;
  /** Immutable content closure of this retained version and its parents. */
  readonly digests: readonly string[];
  /** Verified retained byte count used for storage accounting. */
  readonly chargedBytes: number;
}

/** Verified local recorder must bind the receipt evidence to a protected copy. */
export interface LocalCapturedReplica
{
  /** Exact reserved replica identity. */
  readonly replicaId: string;
  /** Original evidence identity for the verified native copy or absence. */
  readonly evidenceId: string;
  /** Protected provider-local location reference; not a consumer filesystem path. */
  readonly locationRef: string;
  /** Authenticated original provider runtime identity. */
  readonly runtimeIdentityId?: string;
  /** Original Inventory node bound to the provider runtime. */
  readonly nodeId?: string;
  /** Actual verified retained bytes when provided by the local persistence owner. */
  readonly retainedBytes?: number;
  /** Verified portable content roots for the captured replica. */
  readonly roots: readonly RegistryObjectRef[];
  /** Exact authenticated return authority needed for subsequent deletion. */
  readonly releaseAuthority?:StorageReleaseAuthority;
  /** Verified logical blank-seed witness for a Docker Workspace. */
  readonly blankSeed?:DockerBlankSeedWitness;
}
/** Protected storage location and accounting for native execution state. */
export interface NativeCheckpointStorage
{
  /** Exact reserved replica identity. */
  readonly replicaId:string;
  /** Protected provider-local location reference; not a consumer filesystem path. */
  readonly locationRef:string;
  /** Verified retained byte count used for storage accounting. */
  readonly chargedBytes:number;
}
/** Captured from the authenticated Runtime return, never supplied by a consumer. */
export interface StorageReleaseAuthority
{
  /** Original execution backend kind. */
  readonly backendKind:string;
  /** Original Inventory node bound to the provider runtime. */
  readonly nodeId:string;
  /** Native provider namespace that owns the retained object. */
  readonly nativeRuntimeNamespaceId:string;
  /** Exact original tenant allocation identity and generation. */
  readonly identity:{
  /** Installation that issued the original tenant operation. */
  readonly installationId:string;
  /** Authenticated original provider runtime identity. */
  readonly runtimeIdentityId:string;
  /** Original verified provider connection revision. */
  readonly connectionRevisionId:string;
    /** Original tenant allocation identity. */
    readonly allocationId:string;
    /** Original allocation generation. */
    readonly generation:number;
    /** Original authorized operation identity. */
    readonly operationId:string;
    /** Original control version fencing the operation. */
    readonly controlVersion:number;
    /** Tenant-only authority discriminator. */
    readonly purpose:"tenant";};
  /** Exact capture operation fence from the stopped checkout proof. */
  readonly saveFence:CheckoutOperationFence;
}
/** Grant is delivered only by the authenticated Storage-owned Runtime port. It is data,
 * not a consumer credential, and must never authorize tenant commands. */
export interface StorageReclaimGrant
{
 /** Durable identity of this specific reclaim grant. */
 readonly grantId:string;
 /** Authorized Storage owner of the retained object. */
 readonly ownerId:string;
 /** Current durable reclaim claim identity. */
 readonly claimId:string;
 /** Exact retained version or native checkpoint authorized by this grant. */
 readonly target:{
 /** Distinguishes the exact kind of resource, target, receipt or outcome represented at this boundary. */
 readonly kind:"version"|"checkpoint";
 /** Exact retained version or checkpoint identity. */
 readonly id:string;};
 /** Exact reserved replica identity. */
 readonly replicaId:string;
 /** Protected provider-local location reference; not a consumer filesystem path. */
 readonly locationRef:string;
 /** Original authenticated native release authority. */
 readonly origin:StorageReleaseAuthority;
}
/** Native absence evidence or an unresolved outcome; unknown does not imply deletion. */
export type StorageReclaimOutcome =
 | {
 /** Distinguishes the exact kind of resource, target, receipt or outcome represented at this boundary. */
 readonly kind:"absent";
 /** Original exact reclaim grant proven absent. */
 readonly grant:StorageReclaimGrant;
 /** Original evidence identity for the verified native copy or absence. */
 readonly evidenceId:string;}
 | {
 /** Distinguishes the exact kind of resource, target, receipt or outcome represented at this boundary. */
 readonly kind:"unsupported"|"unknown";};
/**
 * Checks original native release authority against the exact stopped checkout fence.
 * @param authority - Original authenticated runtime return authority.
 * @param proof - Exact stopped checkout evidence.
 * @param runtimeIdentityId - Optional expected runtime identity.
 * @param nodeId - Exact Inventory node being inspected.
 * @returns Whether the original authority matches the complete fence.
 */
export function validStorageReleaseAuthority(authority:StorageReleaseAuthority,proof:StoppedCheckoutProof,runtimeIdentityId?:string,nodeId?:string):boolean
{
  const {identity,saveFence}: StorageReleaseAuthority=authority;
  return !!authority.backendKind&&!!authority.nodeId&&!!authority.nativeRuntimeNamespaceId&&!!identity.installationId&&
    !!identity.runtimeIdentityId&&!!identity.connectionRevisionId&&!!identity.operationId&&identity.purpose==="tenant"&&
    identity.allocationId===proof.fence.allocationId&&identity.generation===proof.fence.generation&&
    Number.isSafeInteger(identity.controlVersion)&&identity.controlVersion>=proof.fence.controlVersion&&
    saveFence.operationId===proof.fence.operationId&&saveFence.ticketId===proof.fence.ticketId&&
    saveFence.leaseId===proof.fence.leaseId&&saveFence.allocationId===proof.fence.allocationId&&
    saveFence.generation===proof.fence.generation&&saveFence.controlVersion===proof.fence.controlVersion&&
    (!runtimeIdentityId||identity.runtimeIdentityId===runtimeIdentityId)&&(!nodeId||authority.nodeId===nodeId);
}
/** Current authenticated native capture context and optional checkpoint storage. */
export interface NativeCaptureLocation
{
  /** Authenticated original provider runtime identity. */
  readonly runtimeIdentityId: string;
  /** Protected native checkpoint replica and charged bytes. */
  readonly checkpointStorage?: NativeCheckpointStorage;
  /** Exact authenticated return authority needed for subsequent deletion. */
  readonly releaseAuthority?:StorageReleaseAuthority;
}
/** Verified disk versions, replica metadata and resulting save receipt. */
export interface CapturePublication
{
  /** New immutable retained disk versions. */
  readonly versions: readonly StoredDiskVersion[];
  /** Verified protected replicas for the captured versions. */
  readonly replicas: readonly LocalCapturedReplica[];
  /** Verified save result exposed through the existing storage contract. */
  readonly receipt: SaveReceipt;
  /** Retained checkout or selected checkout provisioning intent. */
  readonly checkout?: CheckoutView;
  /** Optional verified native execution-state receipt and protected location. */
  readonly checkpoint?: NativeCheckpointRef & NativeCaptureLocation & {
  /** Protected native checkpoint replica and charged bytes. */
  readonly checkpointStorage:NativeCheckpointStorage;};
}

const slotKey: (slot: StorageDiskSlot) => string = (slot: StorageDiskSlot): string =>
  slot.kind === "system" ? "system" : slot.slotId;

/**
 * Freeze the exact selected targets before a Runtime capture can start.
 * @param disks - Current checkout disk set.
 * @param intent - Original retention policy.
 * @param fence - Exact original capture operation fence.
 * @param retainExecution - Whether native execution state is requested.
 * @param checkoutId - Optional preserved checkout identity.
 * @param makeId - Identity generator for newly reserved objects.
 * @returns Frozen plan, or absence for discard.
 */
export function planStorageCapture(
  disks: CheckoutDiskSet, intent: RetentionIntent, fence: CheckoutOperationFence,
  retainExecution: boolean, checkoutId?: string, makeId: () => string = randomUUID,
): CapturePlan | undefined
{
  const checked: CheckoutDiskSet = CheckoutDiskSetSchema.parse(disks);
  const policy: RetentionIntent = RetentionIntentSchema.parse(intent);
  if (policy.mode === "discard")
  {
    if (retainExecution || checkoutId)
    {
      throw new CheckoutStorageError("conflict");
    }
    return undefined;
  }
  if (policy.mode !== "checkout" && (retainExecution || checkoutId))
  {
    throw new CheckoutStorageError("conflict");
  }
  const all: boolean = policy.mode === "checkout";
  const selected: Set<string> = new Set<string>(policy.mode === "checkout" ? checked.workspaces.map((x: CheckoutDiskSet["workspaces"][number]) => x.slotId) : policy.workspaceSlotIds);
  const targets: CapturePlan["targets"] = [];
  if (policy.mode === "checkout" || policy.system)
  {
    targets.push({slot:{kind:"system"},parentVersionId:checked.systemVersionId,replicaId:makeId()});
  }
  for (const item of checked.workspaces)
  {
    if (selected.delete(item.slotId))
    {
      targets.push({slot:{kind:"workspace",slotId:item.slotId},parentVersionId:item.versionId,replicaId:makeId()});
    }
  }
  if (selected.size)
  {
    throw new CheckoutStorageError("conflict", "retention_slot_not_in_checkout");
  }
  return CapturePlanSchema.parse({fence,targets,retainExecution,...(all && {checkoutId:checkoutId ?? makeId()})});
}

/**
 * Validate the actual protected per-slot receipts before exposing a retained version or Checkout.
 * @param planInput - Frozen capture plan being verified.
 * @param proofInput - Actual stopped checkout proof.
 * @param parents - Exact retained parent versions.
 * @param replicas - Protected captured replica receipts.
 * @param savedAt - Actual capture publication timestamp.
 * @param native - Optional authenticated native checkpoint context.
 * @param makeId - Identity generator for newly reserved objects.
 * @returns Verified version publication and original save receipt.
 */
export function publishStorageCapture(
  planInput: CapturePlan, proofInput: StoppedCheckoutProof, parents: ReadonlyMap<string, StoredDiskVersion>,
  replicas: readonly LocalCapturedReplica[], savedAt: string, native?: NativeCaptureLocation,
  makeId: () => string = randomUUID,
): CapturePublication
{
  const plan: CapturePlan = CapturePlanSchema.parse(planInput);
  const proof: StoppedCheckoutProof = StoppedCheckoutProofSchema.parse(proofInput);
  if (!matchesCapturePlan(plan, proof) || replicas.length !== proof.disks.length)
    {
      throw new CheckoutStorageError("conflict", "capture_proof_mismatch");
    }
  const protectedReplicas: Map<string, LocalCapturedReplica> = new Map<string, LocalCapturedReplica>(replicas.map((x: LocalCapturedReplica) => [x.replicaId,x]));
  if (protectedReplicas.size !== replicas.length)
  {
    throw new CheckoutStorageError("conflict");
  }
  const checkpointStorage: NativeCheckpointStorage | undefined=native?.checkpointStorage;
  if (proof.nativeCheckpoint && (!native?.runtimeIdentityId || !checkpointStorage ||
      checkpointStorage.replicaId!==proof.nativeCheckpoint.checkpointId || !checkpointStorage.locationRef ||
      !Number.isSafeInteger(checkpointStorage.chargedBytes) || checkpointStorage.chargedBytes<0 ||
      replicas.some((r: LocalCapturedReplica)=>r.replicaId===checkpointStorage.replicaId || r.locationRef===checkpointStorage.locationRef)))
    {
      throw new CheckoutStorageError("conflict","checkpoint_storage_mismatch");
    }
  if (native?.releaseAuthority && !validStorageReleaseAuthority(native.releaseAuthority,proof,native.runtimeIdentityId))
    {
      throw new CheckoutStorageError("conflict","checkpoint_release_authority_mismatch");
    }
  if (replicas.some((r: LocalCapturedReplica)=>r.releaseAuthority&&!validStorageReleaseAuthority(r.releaseAuthority,proof,r.runtimeIdentityId,r.nodeId)))
    {
      throw new CheckoutStorageError("conflict","replica_release_authority_mismatch");
    }
  if (!proof.nativeCheckpoint && checkpointStorage)
  {
    throw new CheckoutStorageError("conflict","unexpected_checkpoint_storage");
  }
  const versions: StoredDiskVersion[] = [];
  let system: Extract<SaveReceipt, {
  /** Checkout receipt discriminator used to select the existing type. */
  kind:"checkout";}>["system"] | null = null;
  const workspaces: Extract<SaveReceipt, {
  /** Checkout receipt discriminator used to select the existing type. */
  kind:"checkout";}>["workspaces"] = [];
  for (const target of plan.targets)
  {
    const disk: StoppedCheckoutProof["disks"][number] = proof.disks.find((x: StoppedCheckoutProof["disks"][number]) => slotKey(x.slot) === slotKey(target.slot))!;
    const parent: StoredDiskVersion | undefined = parents.get(target.parentVersionId);
    const replica: LocalCapturedReplica | undefined = protectedReplicas.get(target.replicaId);
    const original: StorageVersionView | undefined = parent?.view;
    if (!parent || !original || !replica || !replica.locationRef || replica.evidenceId !== disk.evidenceId ||
      original.kind !== target.slot.kind ||
      (target.slot.kind === "workspace" && (original.kind !== "workspace" || original.slotId !== target.slot.slotId)))
      {
        throw new CheckoutStorageError("conflict","capture_slot_or_replica_mismatch");
      }
    for(const root of replica.roots)
    {
      RegistryObjectRefSchema.parse(root);
    }
    const charged: number=replica.retainedBytes??disk.logicalBytes;
    if(!Number.isSafeInteger(charged)||charged<0)
    {
      throw new CheckoutStorageError("conflict","invalid_retained_bytes");
    }
    const fields: Pick<StorageVersionView, "versionId" | "parentVersionIds" | "logicalBytes" | "createdAt"> = {versionId:makeId(),parentVersionIds:[original.versionId],logicalBytes:disk.logicalBytes,createdAt:savedAt};
    const view: StorageVersionView = StorageVersionViewSchema.parse(original.kind === "system"
      ? {...fields,kind:"system",imageVersionId:original.imageVersionId}
      : {...fields,kind:"workspace",slotId:original.slotId,name:original.name});
    if (view.kind === "system")
    {
      if (!parent.platform)
      {
        throw new CheckoutStorageError("conflict","system_platform_missing");
      }
      system={versionId:view.versionId,receiptId:makeId()};
    } else
    {
      workspaces.push({slotId:view.slotId,name:view.name,versionId:view.versionId,receiptId:makeId()});
    }
    versions.push({view,...(parent.platform && {platform:parent.platform}),digests:[...new Set<string>([...parent.digests,...(replica.roots.length?replica.roots.map((x: RegistryObjectRef)=>x.digest):["local:"+replica.replicaId])])],chargedBytes:charged});
  }
  const common: Pick<SaveReceipt, "operationId" | "stopPointId" | "savedAt"> = {operationId:plan.fence.operationId,stopPointId:proof.stopPointId,savedAt};
  if (!plan.checkoutId)
  {
    return {versions,replicas,receipt:SaveReceiptSchema.parse({...common,kind:"versions",system,workspaces})};
  }
  if (!system)
  {
    throw new CheckoutStorageError("conflict");
  }
  const execution: Extract<SaveReceipt, {
  /** Checkout receipt discriminator used to select the existing type. */
  kind:"checkout";}>["execution"] = !plan.retainExecution ? {state:"not_requested"} : proof.nativeCheckpoint
    ? {state:"retained",checkpointId:proof.nativeCheckpoint.checkpointId}
    : {state:"unavailable",reason:"checkpoint_missing"};
  const receipt: SaveReceipt=SaveReceiptSchema.parse({...common,kind:"checkout",checkoutId:plan.checkoutId,system,workspaces,execution});
  const checkout: CheckoutView={checkoutId:plan.checkoutId,stopPointId:proof.stopPointId,savedAt,systemVersionId:system.versionId,
    workspaces:workspaces.map(({slotId,name,versionId}: Extract<SaveReceipt, {
    /** Checkout receipt discriminator used to select the existing type. */
    kind:"checkout";}>["workspaces"][number])=>({slotId,name,versionId}))};
  return {versions,replicas,receipt,checkout,...(proof.nativeCheckpoint && native && checkpointStorage && {checkpoint:{...proof.nativeCheckpoint,...native,checkpointStorage}})};
}
