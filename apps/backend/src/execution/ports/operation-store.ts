import type {
  ExecutionFailure,
  ImageValidationCleanupTransition,
} from "@hitchlet/contracts/internal";
import type { EnvironmentLifecycleFacts } from "@hitchlet/contracts/environment-lifecycle";
import type {
  TicketLifecycleAction,
  TicketLifecycleSnapshot,
  TicketPhaseTransition,
} from "@hitchlet/contracts/ticket-lifecycle";
import type {
  CleanupCompletion,
  ProvisioningLeaseTerms,
  ReadyHandoff,
} from "@hitchlet/environment-lifecycle";
import type {
  BoundProvisionContract,
  ClaimedIntegrityAudit,
  ClaimedOperation,
  CreateEffect,
  FrozenProvisionInputs,
  JournaledResource,
  OperationDeferral,
  OperationRetryStore,
  OwnedResource,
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
  IntegrityAuditWrite,
  IntegrityManifestEntry,
} from "@hitchlet/execution-engine";

interface ClaimedWrite {
  readonly operationId: string;
  readonly operationVersion: number;
  readonly token: string;
  readonly now: number;
}

interface AuditWrite extends ClaimedWrite {
  readonly allocationId: string;
  readonly controlVersion: number;
  readonly epoch: number;
}

/** Persistence operations required by allocation execution and recovery. */
export interface OperationWorkerStore extends OperationRetryStore {
  dueOperations(
    installationId: string,
    epoch: number,
    now: number,
  ): Promise<readonly string[]>;
  dueCleanupOperations(
    installationId: string,
    epoch: number,
    now: number,
  ): Promise<readonly string[]>;
  dueIntegrityAudits(now: number): Promise<readonly IntegrityAuditCandidate[]>;
  claimIntegrityAudit(
    input: ClaimedWrite & { epoch: number; intervalMs: number },
  ): Promise<ClaimedIntegrityAudit | undefined>;
  integrityManifest(
    allocationId: string,
    generation: number,
  ): Promise<readonly IntegrityManifestEntry[]>;
  recordIntegrityAudit(
    input: AuditWrite & IntegrityAuditWrite & { ticketId: string },
  ): Promise<boolean>;
  recordInfrastructureAudit(
    input: AuditWrite & InfrastructureAuditWrite,
  ): Promise<void>;
  claimOperation(input: {
    operationId: string;
    installationId: string;
    epoch: number;
    token: string;
    now: number;
  }): Promise<ClaimedOperation | undefined>;
  readEnvironmentLifecycle(
    allocationId: string,
  ): Promise<EnvironmentLifecycleFacts | undefined>;
  readTicketLifecycle(
    ticketId: string,
  ): Promise<TicketLifecycleSnapshot | undefined>;
  ticketHandoffContext(ticketId: string): Promise<
    | {
        ticket: TicketLifecycleSnapshot;
        terms: ProvisioningLeaseTerms;
      }
    | undefined
  >;
  markProvisioning(
    move: TicketPhaseTransition<
      TicketLifecycleAction.BeginProvisioning,
      "reserved",
      "provisioning"
    >,
    now: number,
  ): Promise<void>;
  assertProvisionActive(
    operationId: string,
    token: string,
    version: number,
    now: number,
  ): Promise<void>;
  beforeCreate(input: ClaimedWrite & { effect: CreateEffect }): Promise<void>;
  unknownCreateEffects(allocationId: string): Promise<boolean>;
  recordResource(input: ResourceJournalEntry): Promise<void>;
  provisionInputs(
    allocationId: string,
  ): Promise<FrozenProvisionInputs | undefined>;
  resolvedContract(id: string): Promise<BoundProvisionContract | undefined>;
  bindResolvedContract(input: ProvisionContractBinding): Promise<void>;
  createOperation(
    allocationId: string,
  ): Promise<ProvisionAttemptFacts | undefined>;
  cleanupResources(
    allocationId: string,
    generation: number,
  ): Promise<readonly JournaledResource[]>;
  completeReady(
    input: ReadyHandoff,
    ticket: TicketPhaseTransition<
      TicketLifecycleAction.ConfirmDelivery,
      "provisioning",
      "ready"
    >,
  ): Promise<void>;
  completeInfrastructure(input: {
    claim: ProvisionCompletionClaim;
    token: string;
    receipt: ReadyReceipt;
    objects: readonly OwnedResource[];
    contractId: string;
    now: number;
  }): Promise<void>;
  finishCleanup(
    input: CleanupCompletion,
    ticket: TicketPhaseTransition<
      TicketLifecycleAction.ConfirmReturn,
      "releasing",
      "released"
    > | null,
    validation?: ImageValidationCleanupTransition,
  ): Promise<void>;
  deferOperation(
    input: ClaimedWrite & {
      allocationId: string;
      ticketId: string | null;
      validationId?: string;
      controlVersion: number;
      decision: OperationDeferral;
      firstExecutionFailure?: ExecutionFailure &
        Readonly<{
          operationId: string;
          runtimeOperationId?: string;
          observedAtMs: number;
          attempt: number;
          operation: "provision" | "cleanup";
        }>;
    },
  ): Promise<void>;
}

/** Image qualification operations needed by the executor. */
export interface ExecutionImageValidations {
  expireDue(now: number): Promise<number>;
  markRunning(id: string, now: number): Promise<void>;
  prepareVerifiedCleanup(
    validationId: string,
  ): Promise<ImageValidationCleanupTransition>;
  terminate(id: string, reason: "execution_failed", now: number): Promise<void>;
  completeTest(input: {
    validationId: string;
    claim: ValidationCompletionClaim;
    token: string;
    receipt: ReadyReceipt;
    objects: readonly OwnedResource[];
    now: number;
  }): Promise<void>;
}
