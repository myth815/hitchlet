import {
  AllocationCreateCalls,
  buildProvisionPlan,
  executeProvisionLifecycle,
  recoverExhaustedProvision,
  reconcileRuntimeIntegrity,
  executeAllocationAttempt,
  OperationRecovery,
  isExecutionMode,
  type AllocationAttemptFailure,
  type IntegrityAuditClaim,
  validateExecutionInspection,
} from "@hitchlet/execution-engine";
import type { ExecutionFailure } from "@hitchlet/contracts/internal";
import type {
  EnvironmentDeliveryPort,
  InitialLeaseWindow,
} from "@hitchlet/contracts/lease-environment";
import {
  EnvironmentLifecycleAction,
  type EnvironmentActionTarget,
  type EnvironmentLifecycleFacts,
} from "@hitchlet/contracts/environment-lifecycle";
import type { TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import { RuntimeAgentResponseError } from "@hitchlet/runtime-client";
import {
  PortainerRequestError,
  PortainerValidationHealthError,
} from "@hitchlet/provider-portainer/errors";
import { supportsContainerEntrypoint } from "@hitchlet/contracts/internal";
import {
  completeReturn,
  matchesReadyReceipt,
  DeliverEnvironment,
  type CleanupCompletion,
  type Handoff,
  recoverCleanup,
} from "@hitchlet/environment-lifecycle";
import { LeaseTiming } from "@hitchlet/leases";
import { TicketLifecycle } from "@hitchlet/tickets";
import type { TicketLifecycleSnapshot } from "@hitchlet/contracts/ticket-lifecycle";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "../../tickets/events/ticket-lifecycle-events.js";
import {
  resourceManifest,
  withResolvedProvisionMounts,
} from "../../environments/index.js";
import { Environment } from "@hitchlet/environments";
import { decodeProvisionNetwork } from "../../network/index.js";
import {
  decodeProvisionMounts,
  restoreProvisionMounts,
  validateProvisionMounts,
} from "../../storage/index.js";
import { randomUUID } from "node:crypto";
import {
  AcceptedAcquireRequestSchema,
  type AcceptedAcquireRequest,
  type ResourceContract,
} from "@hitchlet/contracts";
import type {
  ExecutionPort,
  Inspection,
  ProvisionPlan,
  OwnedResource,
  ReadyReceipt,
} from "../ports/execution-port.js";
import { createHash } from "node:crypto";
import { ResourceContractSchema } from "@hitchlet/contracts/schemas";

import { createAttemptLimit } from "../dispatch/execution-registry.js";
import type {
  ClaimedIntegrityAudit,
  ClaimedOperation,
  JournaledResource,
} from "@hitchlet/execution-contract";
import type {
  ExecutionImageValidations,
  OperationWorkerStore,
} from "../ports/operation-store.js";

/** Runtime inputs and installed ports shared by execution lanes. */
export interface OperationWorkerOptions {
  readonly execution: ExecutionPort;
  readonly installationId: string;
  readonly controllerEpoch?: number;
  readonly events?: TicketLifecycleEvents;
  readonly now?: () => number;
  readonly id?: () => string;
  readonly createCalls?: AllocationCreateCalls;
}

/** Operations the worker coordinates with other domains. */
export interface OperationWorkerDependencies {
  readonly store: OperationWorkerStore;
  readonly validations: ExecutionImageValidations;
  readonly ticketReturns: TicketReturnOperations;
  scheduleDrainedInfrastructure(now: number): Promise<void>;
  canAdmit(nodeId: string, now: number): Promise<boolean>;
  retryBlockedValidations(): Promise<void>;
}

/** Shared durable executor for tenant and internal validation allocations. */
export class OperationWorker {
  private readonly delivery: EnvironmentDeliveryPort<
    ReadyReceipt,
    OwnedResource
  >;
  private readonly leaseTiming: LeaseTiming = new LeaseTiming();
  private readonly clock: () => number;
  private readonly createCalls: AllocationCreateCalls;

  /**
   * Connects execution to the lifecycle and persistence ports supplied by the backend.
   * @param options - Execution adapter, identity, and runtime settings.
   * @param dependencies - Durable operations and cross-domain effects.
   */
  constructor(
    private readonly options: OperationWorkerOptions,
    private readonly dependencies: OperationWorkerDependencies,
  ) {
    this.clock = options.now ?? Date.now;
    this.delivery = new DeliverEnvironment({
      readEnvironmentLifecycle:
        dependencies.store.readEnvironmentLifecycle.bind(dependencies.store),
      commitVerifiedHandoff: this.commitTenantHandoff.bind(this),
    });
    this.createCalls = options.createCalls ?? new AllocationCreateCalls();
  }

  private now(): number {
    return this.clock();
  }

  /**
   * Composes verified delivery with Ticket and Lease writes and publishes after their common commit.
   * @param handoff - Original native proof and the durable execution fence.
   * @returns Whether the authorized handoff was still within its eligible window.
   */
  private async commitTenantHandoff(handoff: Handoff): Promise<boolean> {
    const { provisionDeadline, ...evidence }: Handoff = handoff;
    const context = await this.dependencies.store.ticketHandoffContext(
      handoff.ticketId,
    );
    if (!context || provisionDeadline <= this.now()) return false;
    const starts: number = this.now();
    const window: InitialLeaseWindow | undefined =
      this.leaseTiming.openInitialWindow(context.terms, starts);
    if (!window || starts >= provisionDeadline) return false;

    const ticket = new TicketLifecycle(context.ticket).confirmDelivery();
    await this.dependencies.store.completeReady(
      { ...evidence, ...window },
      ticket,
    );
    this.options.events?.publish(
      TicketLifecycleEvent.Provisioned,
      handoff.ticketId,
    );
    return true;
  }

  /**
   * Records that the environment reserved for this Ticket entered provisioning.
   * @param ticketId - Original Ticket from the claimed operation.
   * @param now - Time of the worker's original attempt.
   */
  private async beginTicketProvisioning(
    ticketId: string,
    now: number,
  ): Promise<void> {
    const snapshot: TicketLifecycleSnapshot | undefined =
      await this.dependencies.store.readTicketLifecycle(ticketId);
    if (snapshot?.phase === "reserved") {
      await this.dependencies.store.markProvisioning(
        new TicketLifecycle(snapshot).beginProvisioning(),
        now,
      );
    }
  }

  /**
   * Commits verified physical absence alongside any Ticket completion it authorizes.
   * @param input - Original return operation and verified absence evidence.
   */
  private async finishEnvironmentCleanup(
    input: CleanupCompletion,
  ): Promise<void> {
    if (input.ticketId === null) {
      if (input.validationId) {
        const verification =
          await this.dependencies.validations.prepareVerifiedCleanup(
            input.validationId,
          );
        await this.dependencies.store.finishCleanup(input, null, verification);
      } else {
        await this.dependencies.store.finishCleanup(input, null);
      }
      return;
    }
    const snapshot: TicketLifecycleSnapshot | undefined =
      await this.dependencies.store.readTicketLifecycle(input.ticketId);
    if (snapshot?.phase !== "releasing") {
      throw Object.assign(
        new Error("Ticket no longer permits verified return"),
        { code: "STORAGE_CAS_FAILED" },
      );
    }
    await this.dependencies.store.finishCleanup(
      input,
      new TicketLifecycle(snapshot).confirmReturn(),
    );
  }
  async reconcile(): Promise<number> {
    await this.dependencies.scheduleDrainedInfrastructure(this.now());
    const due: readonly string[] = await this.dependencies.store.dueOperations(
      this.options.installationId,
      this.options.controllerEpoch ?? 1,
      this.now(),
    );
    let worked = 0;
    for (const operationId of due) if (await this.run(operationId)) worked++;
    worked += await this.reconcileIntegrityAudits();
    return worked;
  }
  /** Run one due cleanup independently of the main provision scan. */
  async reconcileCleanupLane(): Promise<number> {
    const due: readonly string[] =
      await this.dependencies.store.dueCleanupOperations(
        this.options.installationId,
        this.options.controllerEpoch ?? 1,
        this.now(),
      );
    const operationId: string | undefined = due[0];
    if (typeof operationId !== "string") return 0;
    return (await this.run(operationId)) ? 1 : 0;
  }
  /** Read-only integrity audits use the provision operation as their
   * durable cursor. They never transition it out of succeeded or call create. */
  private async reconcileIntegrityAudits(): Promise<number> {
    const epoch: number = this.options.controllerEpoch ?? 1;
    const claimedOperations: Map<string, ClaimedOperation> = new Map<
      string,
      ClaimedOperation
    >();
    return reconcileRuntimeIntegrity({
      now: () => this.now(),
      dueCandidates: () =>
        this.dependencies.store.dueIntegrityAudits(this.now()),
      claim: async (candidate): Promise<IntegrityAuditClaim | undefined> => {
        const token: string = (this.options.id ?? randomUUID)();
        const stored: ClaimedIntegrityAudit | undefined =
          await this.dependencies.store.claimIntegrityAudit({
            operationId: candidate.operationId,
            operationVersion: candidate.operationVersion,
            token,
            epoch,
            now: this.now(),
            intervalMs: 30_000,
          });
        if (!stored) return undefined;
        const {
          operation,
          ticketVersion,
          receiptSnapshot,
        }: ClaimedIntegrityAudit = stored;
        const infrastructure: boolean = operation.purpose === "infrastructure";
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
          epoch,
          kind: infrastructure ? "infrastructure" : "ticket",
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
        if (!infrastructure) stringField(claim.ticketId);
        claimedOperations.set(token, operation);
        return claim;
      },
      plan: async (claim) => {
        const operation: ClaimedOperation | undefined = claimedOperations.get(
          claim.token,
        );
        if (!operation) throw new Error("Integrity audit claim is unavailable");
        return this.plan(operation, claim.operationId);
      },
      inspect: (plan) => this.inspect(plan),
      integrityManifest: (claim) =>
        this.dependencies.store.integrityManifest(
          claim.allocationId,
          claim.generation,
        ),
      manifestHash: (plan, resources) =>
        resourceManifest(plan, resources).manifestHash,
      recordTicketAudit: async (claim, result) => {
        try {
          await this.dependencies.store.recordIntegrityAudit({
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
        } finally {
          claimedOperations.delete(claim.token);
        }
      },
      reportResourceLost: async (claim, reason) => {
        try {
          await this.dependencies.ticketReturns.reportResourceLost({
            id: stringField(claim.ticketId),
            version: claim.ticketVersion,
            detail: reason,
            expectedControlVersion: claim.controlVersion,
            expectedEpoch: claim.epoch,
            auditOperationId: claim.operationId,
            auditToken: claim.token,
            auditOperationVersion: claim.operationVersion,
          });
        } finally {
          claimedOperations.delete(claim.token);
        }
      },
      recordInfrastructureAudit: async (claim, result) => {
        try {
          await this.dependencies.store.recordInfrastructureAudit({
            operationId: claim.operationId,
            allocationId: claim.allocationId,
            token: claim.token,
            operationVersion: claim.operationVersion,
            controlVersion: claim.controlVersion,
            epoch: claim.epoch,
            now: this.now(),
            observed: result.observed,
            diagnostic: result.diagnostic,
          });
        } finally {
          claimedOperations.delete(claim.token);
        }
      },
    });
  }
  /**
   * Reconciles strict deadlines and recovers existing operations before scheduling work.
   * @param onValidationFailure - Reports an image retry failure separately from operation health.
   * @returns The number of operations processed.
   */
  async reconcileBeforeScheduling(
    onValidationFailure?: (error: unknown) => void,
  ): Promise<number> {
    await this.reconcileExpiries();
    return this.reconcileScheduledWork(onValidationFailure);
  }
  /**
   * Reconciles validation and Ticket deadlines outside external operation I/O.
   * @returns Number of Tickets ended during the scan.
   * @throws The original failure or both failures in execution order after both stages run.
   */
  async reconcileExpiries(): Promise<number> {
    let expired: number = 0;
    const failures: unknown[] = [];
    try {
      await this.dependencies.validations.expireDue(this.now());
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      expired = await this.dependencies.ticketReturns.reconcile();
    } catch (error: unknown) {
      failures.push(error);
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        "Validation and Ticket expiry reconciliation failed",
      );
    }
    return expired;
  }
  /**
   * Runs image admission retries and the normal operation pass.
   * @param onValidationFailure - Reports image-local failures independently of operation health.
   * @returns The number of operations processed.
   */
  async reconcileScheduledWork(
    onValidationFailure?: (error: unknown) => void,
  ): Promise<number> {
    try {
      await this.dependencies.retryBlockedValidations();
    } catch (error: unknown) {
      if (!onValidationFailure) throw error;
      onValidationFailure(error);
    }
    return this.reconcile();
  }
  expireDue(): Promise<number> {
    return this.dependencies.ticketReturns.expireDue();
  }
  async run(operationId: string): Promise<boolean> {
    const now = this.now();
    const token = (this.options.id ?? randomUUID)();
    const op = await this.dependencies.store.claimOperation({
      operationId,
      installationId: this.options.installationId,
      epoch: this.options.controllerEpoch ?? 1,
      token,
      now,
    });
    if (!op) return false;
    const provision: boolean = op.kind === "allocation.provision";
    const target: EnvironmentActionTarget = {
      allocationId: op.allocationId,
      generation: op.generation,
      controlVersion: op.controlVersion,
    };
    const environment: EnvironmentLifecycleFacts | undefined =
      await this.dependencies.store.readEnvironmentLifecycle(
        target.allocationId,
      );
    if (
      !environment ||
      !new Environment(environment).allows(
        provision
          ? EnvironmentLifecycleAction.BeginProvisioning
          : EnvironmentLifecycleAction.Reclaim,
        target,
      )
    ) {
      await this.defer(
        op,
        token,
        provision ? "allocation_terminated" : "cleanup_not_current",
      );
      return true;
    }
    await executeAllocationAttempt(
      this.createCalls,
      {
        allocationKey: `${this.options.installationId}:${op.allocationId}`,
        provision,
        desiredPresent: environment.desiredState === "present",
        attemptCount: op.attemptCount,
        requiresCreateJournal: creationJournalRequired(op.result),
        createAttemptLimit: createAttemptLimit(executionMode(op.intent)),
      },
      {
        hasCreateJournal: () => op.result.createJournalVersion === 1,
        renew: () =>
          this.dependencies.store.assertProvisionActive(
            op.id,
            token,
            op.version,
            this.now(),
          ),
        provision: this.provisionClaimed.bind(this, op, operationId, token),
        inspectExhaustedProvision: this.inspectExhaustedProvision.bind(
          this,
          op,
          token,
        ),
        cleanup: this.cleanup.bind(this, op, token),
        defer: this.defer.bind(this, op, token),
        classifyFailure: classifyAttemptFailure.bind(undefined, op),
        terminateValidation: this.terminateFailedValidation.bind(this, op),
      },
    );
    return true;
  }

  private async provisionClaimed(
    op: ClaimedOperation,
    operationId: string,
    token: string,
  ): Promise<void> {
    await this.provision(op, await this.plan(op, operationId), token);
  }

  private async terminateFailedValidation(op: ClaimedOperation): Promise<void> {
    if (typeof op.validationId === "string") {
      await this.dependencies.validations.terminate(
        op.validationId,
        "execution_failed",
        this.now(),
      );
    }
  }

  /**
   * Requests another attempt of the same failed operation.
   * @param operationId - Original operation identity.
   * @param reason - Operator's explanation to record with the retry.
   */
  async retryFailedOperation(
    operationId: string,
    reason: string,
  ): Promise<void> {
    if (
      !(await OperationRecovery.retry(
        this.dependencies.store,
        operationId,
        reason,
        this.now(),
      ))
    )
      throw new Error("Failed allocation operation was not found");
  }
  private async inspect(plan: ProvisionPlan): Promise<Inspection> {
    return validateExecutionInspection(
      plan,
      await this.options.execution.inspect(plan),
    );
  }

  private async inspectExhaustedProvision(
    op: ClaimedOperation,
    token: string,
  ): Promise<void> {
    const plan = await this.plan(op, op.id);
    const subject = operationSubject(op);
    await recoverExhaustedProvision(
      subject.kind === "validation" ? "validation" : "other",
      {
        inspect: () => this.inspect(plan),
        recordObserved: (resources) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.dependencies.store.unknownCreateEffects(op.allocationId),
        provisionObserved: () => this.provision(op, plan, token, false),
        terminateValidation: () =>
          subject.kind === "validation"
            ? this.dependencies.validations.terminate(
                subject.validationId,
                "execution_failed",
                this.now(),
              )
            : Promise.resolve(),
        defer: (reason) => this.defer(op, token, reason),
      },
    );
  }
  private async provision(
    op: ClaimedOperation,
    plan: ProvisionPlan,
    token: string,
    allowCreate = true,
  ): Promise<void> {
    const now = this.now();
    const subject = operationSubject(op);
    const mode: string | undefined = executionMode(op.intent);
    await executeProvisionLifecycle(
      {
        subject: subject.kind,
        desiredPresent: op.desiredState === "present",
        controlCurrent: op.controlVersion === op.allocationControlVersion,
        beforeDeadline: op.deadlineMs > now,
        allowCreate,
        containerHealthcheckPending:
          op.result.awaitedContainerHealthcheck === true,
        requireOwnershipFence: creationJournalRequired(op.result),
      },
      {
        begin: async () => {
          if (subject.kind === "tenant")
            await this.beginTicketProvisioning(subject.ticketId, now);
          else if (subject.kind === "validation")
            await this.dependencies.validations.markRunning(
              subject.validationId,
              now,
            );
        },
        inspect: () => this.inspect(plan),
        admissionOpen: () => this.dependencies.canAdmit(op.nodeId, this.now()),
        create: async () => {
          await this.options.execution.create(plan, {
            beforeCreate: (effect) =>
              this.dependencies.store.beforeCreate({
                operationId: op.id,
                token,
                operationVersion: op.version,
                effect,
                now: this.now(),
              }),
            assertActive: () =>
              this.dependencies.store.assertProvisionActive(
                op.id,
                token,
                op.version,
                this.now(),
              ),
            recordCreated: (resource) => this.recordResource(op, resource),
          });
        },
        recordObserved: (resources) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.dependencies.store.unknownCreateEffects(op.allocationId),
        assertActive: () =>
          this.dependencies.store.assertProvisionActive(
            op.id,
            token,
            op.version,
            this.now(),
          ),
        ready: (inspection) =>
          this.options.execution.ready(plan, inspection.evidence),
        receiptMatches: (resources, receipt) =>
          matchesReadyReceipt(plan, resources, receipt),
        completeInfrastructure: async (receipt, resources) => {
          await this.dependencies.store.completeInfrastructure({
            claim: op,
            token,
            receipt,
            objects: resources,
            contractId: plan.resolved.id,
            now: this.now(),
          });
        },
        completeValidation: async (receipt, resources) => {
          if (subject.kind !== "validation")
            throw new Error("Validation subject changed during provision");
          await this.dependencies.validations.completeTest({
            validationId: subject.validationId,
            claim: op,
            token,
            receipt,
            objects: resources,
            now: this.now(),
          });
        },
        completeTenant: async (receipt, resources) => {
          if (subject.kind !== "tenant")
            throw new Error("Tenant subject changed during provision");
          return this.delivery.confirm({
            receipt,
            executionMode: String(mode),
            provisionDeadline: op.deadlineMs,
            operationId: op.id,
            token,
            operationVersion: op.version,
            allocationId: op.allocationId,
            generation: op.generation,
            controlVersion: op.controlVersion,
            ticketId: subject.ticketId,
            contractId: plan.resolved.id,
            objects: resources,
          });
        },
        defer: (reason) => this.defer(op, token, reason),
      },
    );
  }
  private async recordObjects(
    op: ClaimedOperation,
    objects: readonly OwnedResource[],
  ): Promise<void> {
    for (const item of objects) await this.recordResource(op, item);
  }
  private async recordResource(
    op: ClaimedOperation,
    item: OwnedResource,
  ): Promise<void> {
    await this.dependencies.store.recordResource({
      id: item.id,
      allocationId: op.allocationId,
      nodeId: op.nodeId,
      generation: op.generation,
      kind: item.kind,
      ownership: item.ownership,
      identity: {
        ...item.identity,
        referenceKey: item.referenceKey ?? null,
      },
      observedAtMs: this.now(),
      details: {
        ...item.details,
        contractHash: item.contractHash,
        ...(item.details
          ? {}
          : {
              ...(op.intent.executionMode === "simulator"
                ? { simulator: true }
                : {}),
              detachedOnly: item.ownership === "reference",
            }),
      },
    });
  }
  private async plan(
    op: ClaimedOperation,
    operationId: string,
  ): Promise<ProvisionPlan> {
    const inputs = await this.dependencies.store.provisionInputs(
      op.allocationId,
    );
    if (!inputs) throw new Error("Persisted provision inputs are incomplete");
    const subject: OperationSubject = operationSubject(op);
    const frozen: Readonly<Record<string, unknown>> = inputs.acceptance;
    const frozenConfig: Readonly<Record<string, unknown>> =
      inputs.runtimeConfig;
    const frozenMode = frozenConfig.executionMode;
    const intentMode = op.intent.executionMode;
    if (
      isExecutionMode(frozenMode) &&
      isExecutionMode(intentMode) &&
      frozenMode !== intentMode
    )
      throw new Error(
        "Frozen execution configuration disagrees with operation intent",
      );
    const executionMode = isExecutionMode(frozenMode)
      ? frozenMode
      : isExecutionMode(intentMode)
        ? intentMode
        : undefined;
    if (!executionMode)
      throw new Error("Persisted provision execution mode is unavailable");
    const entrypointOnly =
      executionMode === "portainer" &&
      supportsContainerEntrypoint(inputs.requirements, inputs.access);
    const platformUbuntu =
      executionMode === "hyperv" &&
      objectValue(inputs.requirements.bootstrap ?? {}).mechanism ===
        "hyperv-platform-ubuntu-v1";
    const accepted =
      subject.kind === "tenant"
        ? (AcceptedAcquireRequestSchema.parse(
            inputs.request,
          ) as unknown as AcceptedAcquireRequest)
        : {
            resources: ResourceContractSchema.parse(
              frozen.resources,
            ) as ResourceContract,
            access: {
              protocol:
                entrypointOnly || platformUbuntu
                  ? ("none" as const)
                  : ("ssh" as const),
            },
          };
    const network = objectValue(frozen.network);
    const storage = Array.isArray(frozen.storage)
      ? frozen.storage.map(objectValue)
      : [];
    const requirementsRow: Readonly<Record<string, unknown>> =
      inputs.requirements;
    const requirements = objectValue(
      requirementsRow.bootstrap ?? {
        mechanism: "simulator",
        contractVersion: "1",
        identityReset: true,
      },
    );
    const accessRecipe: Readonly<Record<string, unknown>> = inputs.access;
    const selectionHash = stringField(frozen.selectionHash);
    const boundId: string | null = inputs.resolvedContractId;
    let mounts = decodeProvisionMounts(storage, boundId !== null);
    if (boundId !== null && mounts.length) {
      const bound = await this.dependencies.store.resolvedContract(boundId);
      mounts = restoreProvisionMounts(
        mounts,
        bound?.storageBindings,
        executionMode,
      );
    }
    const networkContract = decodeProvisionNetwork(network, executionMode);
    const binding = stringField(op.connectionRevisionId);
    let plan = buildProvisionPlan({
      executionMode,
      compute: {
        resources: accepted.resources,
        artifactId: stringField(op.imageArtifactId),
        artifactRef: inputs.artifactRef,
        artifactDigest: inputs.artifactDigest,
        guestOS: inputs.guestOs,
        architecture: inputs.architecture,
        requirements: requirementsRow,
      },
      plan: {
        deadlineMs: op.deadlineMs,
        runtimeConfig: { ...frozenConfig, executionMode },
        identity: {
          installationId: this.options.installationId,
          allocationId: op.allocationId,
          generation: op.generation,
          operationId,
          purpose: subject.kind,
          controlVersion: op.controlVersion,
          runtimeIdentityId: inputs.runtimeIdentityId,
          connectionRevisionId: binding,
        },
        accessProtocol: accepted.access.protocol,
        bootstrap: {
          mechanism: stringField(requirements.mechanism),
          contractVersion: stringField(requirements.contractVersion),
          identityReset: requiredTrue(requirements.identityReset),
        },
        access: {
          accessProtocols: stringList(
            accessRecipe.accessProtocols ?? [accepted.access.protocol],
          ) as ("ssh" | "rdp")[],
          ports: numberList(
            accessRecipe.ports ?? [
              accepted.access.protocol === "ssh" ? 22 : 3389,
            ],
          ),
          account:
            typeof accessRecipe.account === "string"
              ? accessRecipe.account
              : "simulator",
          allowedSourceCidrs: stringList(accessRecipe.allowedSourceCidrs ?? []),
          discovery:
            typeof accessRecipe.discovery === "string"
              ? accessRecipe.discovery
              : "simulator",
          readiness:
            typeof accessRecipe.readiness === "string"
              ? accessRecipe.readiness
              : "simulator",
        },
      },
      components: {
        boundId,
        nodeId: inputs.nodeId,
        selectionHash,
        network: networkContract,
        mounts,
      },
    });
    if (
      boundId === null &&
      mounts.length &&
      (executionMode === "portainer" ||
        executionMode === "tart" ||
        executionMode === "hyperv")
    ) {
      if (!this.options.execution.resolveMounts)
        throw new Error("Runtime storage facts unavailable");
      mounts = validateProvisionMounts(
        await this.options.execution.resolveMounts(plan),
      );
      plan = withResolvedProvisionMounts(plan, inputs.nodeId, mounts);
    }
    const { id: contractId, contractHash } = plan.resolved;
    if (boundId !== null) {
      const bound = await this.dependencies.store.resolvedContract(boundId);
      if (
        !bound ||
        bound.contractHash !== contractHash ||
        bound.selectionHash !== selectionHash ||
        bound.nodeId !== inputs.nodeId
      )
        throw new Error("Resolved contract identity mismatch");
      return plan;
    }
    const now = this.now();
    await this.dependencies.store.bindResolvedContract({
      contractId,
      selectionHash,
      now,
      networkRevisionId: networkContract.revisionId,
      denyRevisionId: stringField(network.platformDenyRevisionId),
      contractHash,
      storageBindings: mounts.length ? mounts : storage,
      networkBinding: network,
      allocationId: op.allocationId,
      generation: op.generation,
      controlVersion: op.controlVersion,
      operationId,
      operationVersion: op.version,
      nodeVersion: inputs.nodeVersion,
      subjectVersion: inputs.subjectVersion,
      ownerToken: stringField(op.ownerToken),
    });
    return plan;
  }
  private async cleanup(op: ClaimedOperation, token: string): Promise<void> {
    const createOperation = await this.dependencies.store.createOperation(
      op.allocationId,
    );
    let baseCleanupPlan: ProvisionPlan | undefined;
    const loadBaseCleanupPlan = async (): Promise<ProvisionPlan> => {
      if (baseCleanupPlan) return baseCleanupPlan;
      if (!createOperation)
        throw new Error("Cleanup create intent is unavailable");
      const plan = await this.plan(op, createOperation.id);
      baseCleanupPlan = {
        ...plan,
        deadlineMs: this.now() + 30_000,
        executionPhase: "cleanup",
        cleanupAuthorization: {
          cleanupOperationId: op.id,
          createOperationId: createOperation.id,
          ownerToken: token,
          operationVersion: op.version,
        },
      };
      return baseCleanupPlan;
    };
    const recovery = await recoverCleanup(
      {
        create: createOperation
          ? {
              state: createOperation.state,
              attemptCount: createOperation.attemptCount,
              leaseExpiresAtMs: createOperation.leaseExpiresAtMs,
              hasResolvedContract: op.resolvedContractId !== null,
            }
          : undefined,
      },
      {
        now: this.now.bind(this),
        createPlan: loadBaseCleanupPlan,
        journaledResources: async (plan) => {
          const rows = await this.dependencies.store.cleanupResources(
            op.allocationId,
            op.generation,
          );
          return rows.map((row) => journaledOwnedResource(plan, row));
        },
        cleanupPlan: async (resources) => ({
          ...(await loadBaseCleanupPlan()),
          cleanupResources: resources,
        }),
        inspect: this.inspect.bind(this),
        revokeStop: this.options.execution.revokeStop.bind(
          this.options.execution,
        ),
        recordObserved: async (resources) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.dependencies.store.unknownCreateEffects(op.allocationId),
        destroy: this.options.execution.destroy.bind(this.options.execution),
        defer: (reason) => this.defer(op, token, reason),
      },
    );
    if (recovery.state === "deferred") return;
    const completed: boolean = await completeReturn(
      {
        readEnvironmentLifecycle:
          this.dependencies.store.readEnvironmentLifecycle.bind(
            this.dependencies.store,
          ),
        unknownCreateEffects: this.dependencies.store.unknownCreateEffects.bind(
          this.dependencies.store,
        ),
        finishCleanup: this.finishEnvironmentCleanup.bind(this),
      },
      {
        cleanupEvidence: recovery.evidence,
        operationId: op.id,
        allocationId: op.allocationId,
        generation: op.generation,
        ticketId: typeof op.ticketId === "string" ? op.ticketId : null,
        ...(typeof op.validationId === "string"
          ? { validationId: op.validationId }
          : {}),
        token,
        operationVersion: op.version,
        controlVersion: op.controlVersion,
      },
      this.clock,
    );
    if (!completed)
      await this.defer(op, token, "create_effect_outcome_unknown");
  }
  private async defer(
    op: ClaimedOperation,
    token: string,
    diagnostic = "operation_not_ready",
    failure?: ExecutionFailure,
    healthDeadline?: number,
  ): Promise<void> {
    const now = this.now();
    const attempt = op.attemptCount;
    await this.dependencies.store.deferOperation({
      operationId: op.id,
      allocationId: op.allocationId,
      ticketId: typeof op.ticketId === "string" ? op.ticketId : null,
      ...(typeof op.validationId === "string"
        ? { validationId: op.validationId }
        : {}),
      controlVersion: op.controlVersion,
      token,
      operationVersion: op.version,
      now,
      decision: OperationRecovery.defer(
        attempt,
        now,
        diagnostic,
        healthDeadline,
      ),
      ...(failure && op.result.firstExecutionFailure === undefined
        ? {
            firstExecutionFailure: {
              ...failure,
              ...(failure.provider === "runtime" && failure.operationId
                ? { runtimeOperationId: failure.operationId }
                : {}),
              operationId: op.id,
              observedAtMs: now,
              attempt,
              operation:
                op.kind === "allocation.provision"
                  ? ("provision" as const)
                  : ("cleanup" as const),
            },
          }
        : {}),
    });
  }
}

type OperationSubject =
  | { kind: "tenant"; ticketId: string }
  | { kind: "validation"; validationId: string }
  | { kind: "infrastructure" };
/**
 * Reads the ownership requirement persisted atomically at the provision claim.
 * @param result - Durable claim metadata loaded from the original operation.
 * @returns Whether provisioning requires the create journal.
 */
function creationJournalRequired(
  result: Readonly<Record<string, unknown>>,
): boolean {
  const requirement: unknown = result.requiresCreateJournal;
  return requirement === 1 || requirement === true;
}

function executionMode(
  intent: Readonly<Record<string, unknown>>,
): string | undefined {
  const mode: unknown = intent.executionMode;
  return typeof mode === "string" ? mode : undefined;
}

function classifyAttemptFailure(
  op: ClaimedOperation,
  error: unknown,
): AllocationAttemptFailure {
  if (
    error instanceof PortainerValidationHealthError &&
    op.kind === "allocation.provision" &&
    typeof op.validationId === "string"
  ) {
    if (error.pending) {
      return {
        diagnostic: "container_healthcheck_pending",
        waitUntil: op.deadlineMs,
      };
    }
    return {
      diagnostic:
        error.diagnostic.category === "process_exited"
          ? "container_process_exited"
          : "container_healthcheck_unhealthy",
      detail: error.diagnostic,
      terminateValidation: true,
    };
  }
  return {
    diagnostic: "execution_error",
    detail:
      error instanceof PortainerRequestError
        ? error.diagnostic
        : error instanceof RuntimeAgentResponseError && error.diagnostic
          ? { ...error.diagnostic, statusCode: error.statusCode }
          : {
              provider: "execution",
              stage:
                op.kind === "allocation.provision" ? "provision" : "cleanup",
              category: "unclassified_error",
            },
  };
}

function operationSubject(op: ClaimedOperation): OperationSubject {
  if (op.purpose === "tenant" && typeof op.ticketId === "string")
    return { kind: "tenant", ticketId: op.ticketId };
  if (op.purpose === "validation" && typeof op.validationId === "string")
    return { kind: "validation", validationId: op.validationId };
  if (op.purpose === "infrastructure") return { kind: "infrastructure" };
  throw new Error("Operation allocation subject is invalid");
}
function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`Invalid persisted object (${typeof value})`);
  return value as Record<string, unknown>;
}
function stringField(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error("Persisted string field is missing");
  return value;
}
function stringList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error("Persisted string list is invalid");
  return value as string[];
}
function numberList(value: unknown): number[] {
  return Array.isArray(value) && value.every(Number.isSafeInteger)
    ? (value as number[])
    : [];
}
function expectedManifest(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return undefined;
    const objects = (parsed as Record<string, unknown>).objects;
    if (!Array.isArray(objects)) return undefined;
    const result: string[] = [];
    for (const item of objects) {
      if (typeof item !== "object" || item === null || Array.isArray(item))
        return undefined;
      const resource = item as Record<string, unknown>;
      if (resource.ownership !== "owned") continue;
      if (typeof resource.id !== "string" || typeof resource.kind !== "string")
        return undefined;
      result.push(`${resource.kind}:${resource.id}`);
    }
    return result.sort();
  } catch {
    return undefined;
  }
}
function requiredTrue(value: unknown): true {
  if (value !== true)
    throw new Error("Persisted verification requirement is missing");
  return true;
}
function journaledOwnedResource(
  plan: ProvisionPlan,
  resource: JournaledResource,
): OwnedResource {
  const { id, kind, ownership, details }: JournaledResource = resource;
  if (
    ![
      "container",
      "vm",
      "network_policy",
      "endpoint",
      "storage_reference",
      "volume",
    ].includes(kind)
  )
    throw new Error("Managed resource journal contains an unsupported kind");
  const identity = ownership as unknown as ProvisionPlan["identity"];
  if (
    identity.installationId !== plan.identity.installationId ||
    identity.runtimeIdentityId !== plan.identity.runtimeIdentityId ||
    identity.connectionRevisionId !== plan.identity.connectionRevisionId ||
    identity.allocationId !== plan.identity.allocationId ||
    identity.generation !== plan.identity.generation ||
    identity.purpose !== plan.identity.purpose
  )
    throw new Error(
      "Managed resource journal owner does not match the frozen Operation",
    );
  return {
    id,
    kind: kind as OwnedResource["kind"],
    ownership: "owned",
    ...(typeof ownership.referenceKey === "string"
      ? { referenceKey: ownership.referenceKey }
      : {}),
    details,
    identity,
    contractHash: plan.resolved.contractHash,
    evidence: {
      artifactDigest: plan.artifact.digest,
      resourcesHash: hash(plan.resources),
      networkHash: hash(plan.resolved.network),
      mountsHash: hash(plan.resolved.mounts),
      accessProtocol: plan.accessProtocol,
    },
  };
}
function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
