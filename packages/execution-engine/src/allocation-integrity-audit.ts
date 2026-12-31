import type { LostAllocation } from "@hitchlet/contracts/ticket-return";
import { resourceManifest } from "@hitchlet/environments";
import type {
  ClaimedIntegrityAudit,
  ClaimedOperation,
  Inspection,
  OwnedResource,
  ProjectReplacement,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import type { FrozenProvisionPlanner } from "./frozen-provision-planner.js";
import { expectedManifest, objectValue, stringField } from "./operation-evidence.js";
import type { OperationWorkerStore } from "./operation-store.js";
import {
  reconcileRuntimeIntegrity,
  type InfrastructureAuditWrite,
  type IntegrityAuditCandidate,
  type IntegrityAuditClaim,
  type IntegrityAuditWrite,
  type RuntimeRecoveryEffects,
} from "./runtime-recovery.js";

/** Keeps the claims of one integrity pass tied to their original successful provisions. */
export class AllocationIntegrityAuditPass
{
  /** Original provision operations claimed during this pass, keyed by their audit token. */
  private readonly claimedOperations: Map<string, ClaimedOperation> = new Map<string, ClaimedOperation>();

  /**
   * Sets up one pass against the original execution store and native observations.
   * @param store - Durable audit operations and ownership evidence.
   * @param planner - Provider plans frozen at allocation time.
   * @param epoch - Active controller epoch.
   * @param nextToken - Source of audit claim tokens.
   * @param now - Controller clock used by the audit fence.
   * @param inspect - Provider observation already checked against the original plan.
   * @param reportLoss - Ticket return operation for verified loss evidence.
   * @param stop - Cancellation from the owning Controller lane.
   * @param observations - Optional native read executor.
   * @param work - Engine slots shared by this worker's overlapping audit scans.
   * @param endpoint - Resolve the original managed project under the audit claim.
   * @param verifyMember - Check the original Linux guest against its live lease and project.
   */
  public constructor(
    private readonly store: Pick<OperationWorkerStore, "dueIntegrityAudits" | "claimIntegrityAudit" | "renewDockerIntegrityAudit" | "recordIntegrityAudit" | "recordInfrastructureAudit" | "integrityManifest" | "replaceProject">,
    private readonly planner: FrozenProvisionPlanner,
    private readonly epoch: number,
    private readonly nextToken: () => string,
    private readonly now: () => number,
    private readonly inspect: (plan: ProvisionPlan) => Promise<Inspection>,
    private readonly reportLoss: (input: LostAllocation) => Promise<void>,
    private readonly stop?: AbortSignal,
    private readonly observations?: import("@hitchlet/contracts/observation-execution").ObservationExecution,
    private readonly work?: import("./engine-work-queue.js").EngineWorkQueue,
    private readonly endpoint?: RuntimeRecoveryEffects["endpoint"],
    private readonly verifyMember?: (ticketId: string, nodeId: string, resources: readonly OwnedResource[], active: () => Promise<void>) => Promise<void>,
  )
  {
  }

  /**
   * Reconciles previously delivered allocations through their durable audit cursors.
   * @returns Number of audit claims acquired.
   */
  public async reconcile(): Promise<number>
  {
    return reconcileRuntimeIntegrity({
      ...(this.stop && {stop:this.stop}),
      now: this.now,
      ...(this.endpoint && { endpoint: this.endpoint }),
      ...(this.store.replaceProject && {
        replaceProject: (claim: IntegrityAuditClaim, change: ProjectReplacement) => this.store.replaceProject!(claim, change, this.now()),
      }),
      dueCandidates: (): Promise<readonly IntegrityAuditCandidate[]> => this.store.dueIntegrityAudits(this.now()),
      claim: this.claim.bind(this),
      renewDockerAudit: (claim: IntegrityAuditClaim) =>
        this.store.renewDockerIntegrityAudit(claim.operationId, claim.token, claim.operationVersion, this.now()),
      plan: this.plan.bind(this),
      inspect: (plan: ProvisionPlan) => this.observations
        ? this.observations.run(this.inspect.bind(undefined, plan))
        : this.inspect(plan),
      integrityManifest: (claim: IntegrityAuditClaim) =>
        this.store.integrityManifest(claim.allocationId, claim.generation),
      manifestHash: (plan: ProvisionPlan, resources: readonly OwnedResource[]) =>
        resourceManifest(plan, resources).manifestHash,
      recordTicketAudit: this.recordTicketAudit.bind(this),
      reportResourceLost: this.reportResourceLost.bind(this),
      recordInfrastructureAudit: this.recordInfrastructureAudit.bind(this),
    }, this.observations, this.work);
  }

  /**
   * Acquires the durable audit claim and its original successful operation.
   * @param candidate - Due audit cursor from storage.
   * @returns Current claim facts, or undefined when another worker won.
   */
  private async claim(candidate: IntegrityAuditCandidate): Promise<IntegrityAuditClaim | undefined>
  {
    const token: string = (this.nextToken)();
    const stored: ClaimedIntegrityAudit | undefined =
      await this.store.claimIntegrityAudit({
        operationId: candidate.operationId,
        operationVersion: candidate.operationVersion,
        token,
        epoch: this.epoch,
        now: this.now(),
        intervalMs: 30_000,
      });
    if (!stored)
    {
      return undefined;
    }
    const {
      operation,
      ticketVersion,
      receiptSnapshot,
    }: ClaimedIntegrityAudit = stored;
    const infrastructure: boolean = operation.purpose === "infrastructure" || operation.intent.managedHyperVUbuntu === true;
    const receipt: Readonly<Record<string, unknown>> = operation.result;
    const expectedInfrastructure: Record<string, unknown> = infrastructure
      ? objectValue(receipt.infrastructure)
      : {};
    const claim: IntegrityAuditClaim = {
      operationId: operation.id,
      allocationId: operation.allocationId,
      ticketId: operation.ticketId ?? undefined,
      generation: operation.generation,
      ticketVersion,
      token,
      operationVersion: operation.version,
      controlVersion: operation.controlVersion,
      epoch: this.epoch,
      kind: infrastructure ? "infrastructure" : "ticket",
      ...(operation.intent.executionMode === "docker" && { docker: true }),
      ...(this.endpoint && !infrastructure && operation.kind === "allocation.provision" &&
        operation.purpose === "tenant" && operation.intent.executionMode === "docker" &&
        operation.desiredState === "present" && operation.controlVersion === operation.allocationControlVersion &&
        operation.ownerToken === token && { project: { nodeId: operation.nodeId, createEffects: receipt.createEffects } }),
      integritySnapshot: receiptSnapshot,
      expectedManifest: infrastructure
        ? undefined
        : expectedManifest(receiptSnapshot),
      expectedInfrastructureIdentity: {
        vmId:
          typeof expectedInfrastructure.vmId === "string"
            ? expectedInfrastructure.vmId
            : undefined,
        guestSystemUuid:
          typeof expectedInfrastructure.guestSystemUuid === "string"
            ? expectedInfrastructure.guestSystemUuid
            : undefined,
        engineId:
          typeof expectedInfrastructure.engineId === "string"
            ? expectedInfrastructure.engineId
            : undefined,
      },
      expectedInfrastructureManifestHash:
        typeof receipt.manifestHash === "string"
          ? receipt.manifestHash
          : undefined,
    };
    if (!infrastructure)
    {
      stringField(claim.ticketId);
    }
    this.claimedOperations.set(token, operation);
    return claim;
  }

  /**
   * Builds the frozen plan without issuing a native operation.
   * @param claim - Acquired audit ownership.
   * @returns The original provider plan.
   */
  private async plan(claim: IntegrityAuditClaim): Promise<ProvisionPlan>
  {
    const operation: ClaimedOperation | undefined = this.claimedOperations.get(
      claim.token,
    );
    if (!operation)
    {
      throw new Error("Integrity audit claim is unavailable");
    }
    const plan: ProvisionPlan = await this.planner.resolve(operation, claim.operationId);
    const verify: typeof this.verifyMember = this.verifyMember;
    if (!verify || claim.kind !== "ticket" || !claim.ticketId ||
      (operation.intent.executionMode !== "tart" && !(operation.intent.executionMode === "hyperv" && plan.guestProject)) ||
      operation.desiredState !== "present" || operation.ownerToken !== claim.token ||
      operation.controlVersion !== operation.allocationControlVersion)
    {
      return plan;
    }
    const ticketId: string = claim.ticketId;
    return {
      ...plan,
      assertGuestActive: (vm: OwnedResource) => verify(ticketId, operation.nodeId, [vm], async () => this.stop?.throwIfAborted()),
    };
  }

  /**
   * Records a Ticket audit under its observed operation fence.
   * @param claim - Acquired audit ownership.
   * @param result - Observation to record.
   */
  private async recordTicketAudit(claim: IntegrityAuditClaim, result: IntegrityAuditWrite): Promise<void>
  {
    try
    {
      await this.store.recordIntegrityAudit({
        operationId: claim.operationId,
        allocationId: claim.allocationId,
        ticketId: stringField(claim.ticketId),
        token: claim.token,
        operationVersion: claim.operationVersion,
        controlVersion: claim.controlVersion,
        epoch: claim.epoch,
        now: this.now(),
        state: result.state,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.endpointHost !== undefined
          ? { endpointHost: result.endpointHost }
          : {}),
        ...(result.endpointPort !== undefined
          ? { endpointPort: result.endpointPort }
          : {}),
      });
    } finally
    {
      this.claimedOperations.delete(claim.token);
    }
  }

  /**
   * Reports verified native resource loss to the Ticket owner.
   * @param claim - Acquired audit ownership.
   * @param reason - Evidence-backed loss diagnostic.
   */
  private async reportResourceLost(claim: IntegrityAuditClaim, reason: string): Promise<void>
  {
    try
    {
      await this.reportLoss({
        id: stringField(claim.ticketId),
        version: claim.ticketVersion,
        detail: reason,
        expectedControlVersion: claim.controlVersion,
        expectedEpoch: claim.epoch,
        auditOperationId: claim.operationId,
        auditToken: claim.token,
        auditOperationVersion: claim.operationVersion,
      });
    } finally
    {
      this.claimedOperations.delete(claim.token);
    }
  }

  /**
   * Records an infrastructure audit under its observed operation fence.
   * @param claim - Acquired audit ownership.
   * @param result - Original infrastructure state and diagnostic.
   */
  private async recordInfrastructureAudit(claim: IntegrityAuditClaim, result: InfrastructureAuditWrite): Promise<void>
  {
    try
    {
      await this.store.recordInfrastructureAudit({
        operationId: claim.operationId,
        allocationId: claim.allocationId,
        token: claim.token,
        operationVersion: claim.operationVersion,
        controlVersion: claim.controlVersion,
        epoch: claim.epoch,
        now: this.now(),
        observed: result.observed,
        diagnostic: result.diagnostic,
        ...(result.guestHost === undefined ? {} : { guestHost: result.guestHost }),
      });
    } finally
    {
      this.claimedOperations.delete(claim.token);
    }
  }
}
