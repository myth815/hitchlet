import type { EngineWork } from "./engine-work-queue.js";
import type { ExecutionFailure } from "@hitchlet/contracts/internal";
import type { EnvironmentLifecycleFacts } from "@hitchlet/contracts/environment-lifecycle";
import type { CleanupReturnProgress } from "@hitchlet/environment-lifecycle";
import type {
  BoundProvisionContract,
  ClaimedIntegrityAudit,
  ClaimedOperation,
  CreateEffect,
  FrozenProvisionInputs,
  DockerProvisionRecovery,
  JournaledResource,
  OperationDeferral,
  OperationRetryStore,
  OwnedResource,
  ProjectReplacement,
  ProvisionAttemptFacts,
  ProvisionCompletionClaim,
  ProvisionContractBinding,
  ResourceJournalEntry,
  ReadyReceipt,
  ValidationCompletionClaim,
} from "@hitchlet/execution-contract";
import type {
  InfrastructureAuditWrite,
  IntegrityAuditCandidate,
  IntegrityAuditClaim,
  IntegrityAuditWrite,
  IntegrityManifestEntry,
} from "./runtime-recovery.js";

/** Identity and expiry clock used by writes under an acquired operation. */
interface ClaimedWrite
{
  /** Original durable operation. */
  readonly operationId: string;
  /** Claimed version checked on write. */
  readonly operationVersion: number;
  /** Current owner of the operation. */
  readonly token: string;
  /** Current time in epoch milliseconds. */
  readonly now: number;
}

/** Original allocation and control epoch of an audit write. */
interface AuditWrite extends ClaimedWrite
{
  /** Audited allocation. */
  readonly allocationId: string;
  /** Allocation revision covered by the observation. */
  readonly controlVersion: number;
  /** Active controller epoch. */
  readonly epoch: number;
}

/** Identifies the observed Ticket for a guarded audit result. */
interface TicketAuditWrite extends AuditWrite, IntegrityAuditWrite
{
  /** Ticket occupying the audited allocation. */
  readonly ticketId: string;
}

/** Attempts to acquire a due integrity audit. */
interface AuditClaim extends ClaimedWrite
{
  /** Active controller epoch. */
  readonly epoch: number;
  /** Delay in milliseconds before the subsequent audit can be attempted. */
  readonly intervalMs: number;
}

/** Identifies a due operation for its original installation. */
interface OperationClaim
{
  /** Durable operation identity. */
  readonly operationId: string;
  /** Installation that owns the allocation. */
  readonly installationId: string;
  /** Active controller epoch. */
  readonly epoch: number;
  /** Token to write as the owner of the claim. */
  readonly token: string;
  /** Controller time in epoch milliseconds. */
  readonly now: number;
}

/** Writes the provider's create intent before its first external effect. */
interface JournalCreate extends ClaimedWrite
{
  /** Exact create effect about to be issued. */
  readonly effect: CreateEffect;
}

/** Native evidence used to record completion of original infrastructure. */
interface InfrastructureCompletion
{
  /** Original guarded provision operation. */
  readonly claim: ProvisionCompletionClaim;
  /** Current owner token. */
  readonly token: string;
  /** Verified provider readiness. */
  readonly receipt: ReadyReceipt;
  /** Original resources in the native manifest. */
  readonly objects: readonly OwnedResource[];
  /** Durable provisioning contract bound to the original allocation. */
  readonly contractId: string;
  /** Current controller time. */
  readonly now: number;
}

/** Portable first failure recorded on the original operation. */
type FirstExecutionFailure = ExecutionFailure & FailureObservation;

/** Binds a safe diagnostic to the original operation and attempt. */
interface FailureObservation
{
  /** Original durable operation identifier. */
  readonly operationId: string;
  /** Runtime request identifier, when provided by the native observation. */
  readonly runtimeOperationId?: string;
  /** Controller time when the diagnostic was obtained. */
  readonly observedAtMs: number;
  /** Original claim's attempt index. */
  readonly attempt: number;
  /** Operation phase in which the failure occurred. */
  readonly operation: "provision" | "cleanup";
}

/** Carries a deferred execution decision to the write fence. */
interface DeferredOperation extends ClaimedWrite
{
  /** Allocation owned by the claim. */
  readonly allocationId: string;
  /** Related Ticket, if the allocation serves a tenant. */
  readonly ticketId: string | null;
  /** Related qualification, if this is a validation allocation. */
  readonly validationId?: string;
  /** Allocation control version covered by the decision. */
  readonly controlVersion: number;
  /** Engine-selected state, delay, and stable diagnostic. */
  readonly decision: OperationDeferral;
  /** First classified native diagnostic, when one is available. */
  readonly firstExecutionFailure?: FirstExecutionFailure;
  /** Bounded native evidence and retry decision for the original Ticket. */
  readonly dockerRecovery?: DockerProvisionRecovery;
}

/** Image qualification evidence covered by a current execution claim. */
interface ValidationCompletion
{
  /** Image qualification owning this allocation. */
  readonly validationId: string;
  /** Original provision claim and its frozen artifact context. */
  readonly claim: ValidationCompletionClaim;
  /** Current owner token. */
  readonly token: string;
  /** Verified provider readiness. */
  readonly receipt: ReadyReceipt;
  /** Original resources in the native manifest. */
  readonly objects: readonly OwnedResource[];
  /** Current controller time. */
  readonly now: number;
}

/** Persistence operations required by allocation execution and recovery. */
export interface OperationWorkerStore extends OperationRetryStore
{
  /**
   * Advances one isolated project replacement under the original audit.
   * @param claim - Held audit ownership.
   * @param change - Ordered replacement intent or readback.
   * @param now - Controller time in epoch milliseconds.
   */
  replaceProject?(claim: IntegrityAuditClaim, change: ProjectReplacement, now: number): Promise<void>;
  /**
   * Lists due original operations with the Engine that owns their allocation.
   * @param installationId - Installation that owns the operations.
   * @param epoch - Active controller epoch.
   * @param now - Current controller time.
   * @param kind - Provision or cleanup, or both when a caller owns both lanes.
   * @returns Due identities in durable scheduling order.
   */
  dueAllocationWork(installationId: string, epoch: number, now: number, kind: "allocation.provision" | "allocation.cleanup" | null): Promise<readonly EngineWork[]>;

  /**
   * Reads due audits for successfully provisioned allocations.
   * @param now - The current controller time.
   * @returns Operations eligible for a read-only native check.
   */
  dueIntegrityAudits(now: number): Promise<readonly IntegrityAuditCandidate[]>;

  /**
   * Claims the original audit cursor without starting another create.
   * @param input - Current audit fence and candidate identity.
   * @returns The claimed audit or undefined when ownership changed.
   */
  claimIntegrityAudit(input: AuditClaim): Promise<ClaimedIntegrityAudit | undefined>;

  /**
   * Renews the current Docker read-only audit on its original allocation.
   * @param operationId - Audited operation.
   * @param token - Original audit owner.
   * @param version - Claimed revision.
   * @param now - Controller clock in epoch milliseconds.
   * @returns The renewed claim expiry in epoch milliseconds.
   */
  renewDockerIntegrityAudit(operationId: string, token: string, version: number, now: number): Promise<number>;

  /**
   * Looks up expected resources for the original allocation generation.
   * @param allocationId - Audited allocation.
   * @param generation - Generation covered by the audit.
   * @returns Journaled resources and last observed states.
   */
  integrityManifest(allocationId: string, generation: number): Promise<readonly IntegrityManifestEntry[]>;

  /**
   * Writes a tenant allocation audit under the same operation fence.
   * @param input - Current audit and verified observation.
   * @returns Whether the original observation was committed.
   */
  recordIntegrityAudit(input: TicketAuditWrite): Promise<boolean>;

  /**
   * Writes an infrastructure audit under the same operation fence.
   * @param input - Current audit and native infrastructure observation.
   */
  recordInfrastructureAudit(input: AuditWrite & InfrastructureAuditWrite): Promise<void>;

  /**
   * Claims an original due operation.
   * @param input - Installation, operation and proposed claim token.
   * @returns Durable claim facts, or undefined if another worker won or the operation is not due.
   */
  claimOperation(input: OperationClaim): Promise<ClaimedOperation | undefined>;

  /**
   * Reads the requested and confirmed environment state.
   * @param allocationId - Original controlled allocation.
   * @returns Lifecycle facts, if currently known.
   */
  readEnvironmentLifecycle(allocationId: string): Promise<EnvironmentLifecycleFacts | undefined>;

  /**
   * Revalidates current ownership before a provider side effect.
   * @param operationId - Original durable operation.
   * @param token - Current owner token.
   * @param version - Claimed operation version.
   * @param now - Current controller time in epoch milliseconds.
   * @returns The renewed claim expiry in epoch milliseconds.
   */
  assertProvisionActive(operationId: string, token: string, version: number, now: number): Promise<number>;

  /**
   * Renews the original cleanup claim for native or Storage effects.
   * @param operationId - Original cleanup operation.
   * @param token - Current owner token.
   * @param version - Current claim version.
   * @param now - Current Controller clock in epoch milliseconds.
   * @returns The renewed claim expiry in epoch milliseconds.
   */
  renewCleanupClaim(operationId: string, token: string, version: number, now: number): Promise<number>;

  /**
   * Records a durable handoff and releases verified compute under the original cleanup claim.
   * @param input - Original ownership and independently verified return progress.
   */
  recordCleanupReturnProgress(input: CleanupReturnProgress): Promise<void>;

  /**
   * Journals create intent before issuing the provider request.
   * @param input - Original fence and exact external effect.
   */
  beforeCreate(input: JournalCreate): Promise<void>;

  /**
   * Reads whether any original create still has an unknown outcome.
   * @param allocationId - Allocation whose effects must be reconciled.
   * @returns Whether at least one create effect remains unknown.
   */
  unknownCreateEffects(allocationId: string): Promise<boolean>;

  /**
   * Records a verified resource in the original journal.
   * @param input - Provider resource and observed ownership.
   */
  recordResource(input: ResourceJournalEntry): Promise<void>;

  /**
   * Reads the frozen selected inputs during provision or recovery.
   * @param allocationId - Original controlled allocation.
   * @returns The immutable inputs when available.
   */
  provisionInputs(allocationId: string): Promise<FrozenProvisionInputs | undefined>;

  /**
   * Reads a bound contract for repeat execution or cleanup.
   * @param id - Originally bound contract identity.
   * @returns Verified binding facts when found.
   */
  resolvedContract(id: string): Promise<BoundProvisionContract | undefined>;

  /**
   * Records the first binding under the original operation fence.
   * @param input - Resolved contract and original guarded allocation.
   */
  bindResolvedContract(input: ProvisionContractBinding): Promise<void>;

  /**
   * Reads the original provision attempt from which cleanup recovers.
   * @param allocationId - Allocation being checked or removed.
   * @returns The original creation facts, if available.
   */
  createOperation(allocationId: string): Promise<ProvisionAttemptFacts | undefined>;

  /**
   * Reads original resources which may still require cleanup.
   * @param allocationId - Allocation under return.
   * @param generation - Native generation under return.
   * @returns The durable journal for this generation.
   */
  cleanupResources(allocationId: string, generation: number): Promise<readonly JournaledResource[]>;

  /**
   * Commits confirmed infrastructure readiness under the original claim.
   * @param input - Verified resources and operation authorization.
   */
  completeInfrastructure(input: InfrastructureCompletion): Promise<void>;

  /**
   * Records a retry or failure on the same durable operation.
   * @param input - Original claim with the engine's next decision.
   */
  deferOperation(input: DeferredOperation): Promise<void>;
}

/** Image qualification operations needed by the executor. */
export interface ExecutionImageValidations
{
  /**
   * Records the start of an original qualification.
   * @param id - Image qualification identity.
   * @param now - Controller time in epoch milliseconds.
   */
  markRunning(id: string, now: number): Promise<void>;

  /**
   * Ends a failed qualification while preserving its cleanup intent.
   * @param id - Original qualification identity.
   * @param reason - Native execution's terminal qualification reason.
   * @param now - Controller time in epoch milliseconds.
   */
  terminate(id: string, reason: "execution_failed", now: number): Promise<void>;

  /**
   * Commits verification of the original qualification.
   * @param input - Native readiness evidence and active claim.
   */
  completeTest(input: ValidationCompletion): Promise<void>;
}
