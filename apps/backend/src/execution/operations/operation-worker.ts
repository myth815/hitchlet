import {
  AllocationCreateCalls,
  buildProvisionPlan,
  executeProvisionLifecycle,
  recoverExhaustedProvision,
  reconcileRuntimeIntegrity,
  executeAllocationAttempt,
  type AllocationAttemptFailure,
  type IntegrityAuditCandidate,
  type IntegrityAuditClaim,
  type IntegrityManifestEntry,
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
import { admissionOpen } from "../../maintenance/data-maintenance/maintenance.js";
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
import { createTicketReturns } from "../../workflows/return-environment/reconcile-ticket-returns.js";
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
import { StorageError, type Storage } from "../../persistence/index.js";
import type {
  ExecutionPort,
  Inspection,
  ProvisionPlan,
  OwnedResource,
  ReadyReceipt,
} from "../ports/execution-port.js";
import { createHash } from "node:crypto";
import { ImageValidationService } from "@hitchlet/images";
import { ResourceContractSchema } from "@hitchlet/contracts/schemas";
import { SQLiteValidationStore } from "../../images/storage/validation-store.js";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import { SQLiteHyperVUbuntuStore } from "@hitchlet/sqlite/execution";
import type { ExecutionSelection } from "../dispatch/execution-dispatcher.js";

import {
  createAttemptLimit,
  executionCreateJournalPolicy,
} from "../dispatch/execution-registry.js";

type Row = Record<string, string | number | bigint | null>;
export { AllocationCreateCalls } from "@hitchlet/execution-engine";

/** Shared durable executor for tenant and internal validation allocations. */
export class OperationWorker {
  private readonly store: SQLiteOperationStore;
  private readonly delivery: EnvironmentDeliveryPort<
    ReadyReceipt,
    OwnedResource
  >;
  private readonly ticketReturns: TicketReturnOperations;
  private readonly leaseTiming: LeaseTiming = new LeaseTiming();
  private readonly clock: () => number;
  private readonly validations: SQLiteValidationStore;
  private readonly ubuntu: SQLiteHyperVUbuntuStore;
  private readonly createCalls: AllocationCreateCalls;
  constructor(
    private readonly options: {
      storage: Storage;
      execution: ExecutionPort;
      installationId: string;
      controllerEpoch?: number;
      enabledExecutionMode?: ExecutionSelection;
      events?: TicketLifecycleEvents;
      now?: () => number;
      id?: () => string;
      createCalls?: AllocationCreateCalls;
    },
  ) {
    this.store = new SQLiteOperationStore(
      options.storage,
      executionCreateJournalPolicy,
    );
    this.ubuntu = new SQLiteHyperVUbuntuStore(options.storage);
    this.clock = options.now ?? Date.now;
    this.delivery = new DeliverEnvironment({
      readEnvironmentLifecycle: this.store.readEnvironmentLifecycle.bind(
        this.store,
      ),
      commitVerifiedHandoff: this.commitTenantHandoff.bind(this),
    });
    this.ticketReturns = createTicketReturns(
      options.storage,
      this.clock,
      options.id ?? randomUUID,
      options.events,
    );
    this.createCalls = options.createCalls ?? new AllocationCreateCalls();
    this.validations = new SQLiteValidationStore(options.storage, () =>
      this.now(),
    );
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
    const context = await this.store.ticketHandoffContext(handoff.ticketId);
    if (!context || provisionDeadline <= this.now()) return false;
    const starts: number = this.now();
    const window: InitialLeaseWindow | undefined =
      this.leaseTiming.openInitialWindow(context.terms, starts);
    if (!window || starts >= provisionDeadline) return false;

    const ticket = new TicketLifecycle(context.ticket).confirmDelivery();
    await this.store.completeReady({ ...evidence, ...window }, ticket);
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
      await this.store.readTicketLifecycle(ticketId);
    if (snapshot?.phase === "reserved") {
      await this.store.markProvisioning(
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
      await this.store.finishCleanup(input, null);
      return;
    }
    const snapshot: TicketLifecycleSnapshot | undefined =
      await this.store.readTicketLifecycle(input.ticketId);
    if (snapshot?.phase !== "releasing") {
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Ticket no longer permits verified return",
      );
    }
    await this.store.finishCleanup(
      input,
      new TicketLifecycle(snapshot).confirmReturn(),
    );
  }
  async reconcile(): Promise<number> {
    await this.ubuntu.scheduleDrained(this.now());
    const rows = await this.store.dueOperations(
      this.options.installationId,
      this.options.controllerEpoch ?? 1,
      this.now(),
    );
    let worked = 0;
    for (const row of rows)
      if (typeof row.id === "string" && (await this.run(row.id))) worked++;
    worked += await this.reconcileIntegrityAudits();
    return worked;
  }
  /** Run one due cleanup independently of the main provision scan. */
  async reconcileCleanupLane(): Promise<number> {
    const rows = await this.store.dueCleanupOperations(
      this.options.installationId,
      this.options.controllerEpoch ?? 1,
      this.now(),
    );
    const operationId = rows[0]?.id;
    if (typeof operationId !== "string") return 0;
    return (await this.run(operationId)) ? 1 : 0;
  }
  /** Read-only integrity audits use the provision operation as their
   * durable cursor. They never transition it out of succeeded or call create. */
  private async reconcileIntegrityAudits(): Promise<number> {
    const epoch: number = this.options.controllerEpoch ?? 1;
    const claimedRows: Map<string, Row> = new Map<string, Row>();
    return reconcileRuntimeIntegrity({
      now: () => this.now(),
      dueCandidates: async () => {
        const rows: Row[] = await this.store.dueIntegrityAudits(this.now());
        const candidates: IntegrityAuditCandidate[] = [];
        for (const row of rows) {
          if (typeof row.id === "string") {
            candidates.push({
              operationId: row.id,
              operationVersion: Number(row.version),
            });
          }
        }
        return candidates;
      },
      claim: async (candidate): Promise<IntegrityAuditClaim | undefined> => {
        const token: string = (this.options.id ?? randomUUID)();
        const row: Row | undefined = await this.store.claimIntegrityAudit({
          operationId: candidate.operationId,
          operationVersion: candidate.operationVersion,
          token,
          epoch,
          now: this.now(),
          intervalMs: 30_000,
        });
        if (!row) return undefined;
        const operationId: string = stringField(val(row, "id"));
        const infrastructure: boolean =
          val(row, "purpose") === "infrastructure";
        const receipt: Record<string, unknown> = parseObject(row.result_json);
        const expectedInfrastructure: Record<string, unknown> = infrastructure
          ? objectValue(receipt.infrastructure)
          : {};
        const claim: IntegrityAuditClaim = {
          operationId,
          allocationId: stringField(val(row, "allocation_id")),
          ticketId:
            typeof row.ticket_id === "string" ? row.ticket_id : undefined,
          generation: Number(row.generation),
          ticketVersion: Number(row.ticket_version),
          token,
          operationVersion: Number(row.version),
          controlVersion: Number(row.control_version),
          epoch,
          kind: infrastructure ? "infrastructure" : "ticket",
          integritySnapshot: row.actual_resources_json,
          expectedManifest: infrastructure
            ? undefined
            : expectedManifest(row.actual_resources_json),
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
        claimedRows.set(token, row);
        return claim;
      },
      plan: async (claim) => {
        const row: Row | undefined = claimedRows.get(claim.token);
        if (!row) throw new Error("Integrity audit claim row is unavailable");
        return this.plan(row, claim.operationId);
      },
      inspect: (plan) => this.inspect(plan),
      integrityManifest: async (claim) => {
        const rows: Row[] = await this.store.integrityManifest(
          claim.allocationId,
          claim.generation,
        );
        return rows.map(
          (row: Row): IntegrityManifestEntry => ({
            key: `${stringField(val(row, "kind"))}:${stringField(val(row, "id"))}`,
            ownership:
              val(row, "ownership") === "owned" ? "owned" : "reference",
            observed:
              val(row, "observed_state") === "present" ? "present" : "missing",
          }),
        );
      },
      manifestHash: (plan, resources) =>
        resourceManifest(plan, resources).manifestHash,
      recordTicketAudit: async (claim, result) => {
        try {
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
        } finally {
          claimedRows.delete(claim.token);
        }
      },
      reportResourceLost: async (claim, reason) => {
        try {
          await this.ticketReturns.reportResourceLost({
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
          claimedRows.delete(claim.token);
        }
      },
      recordInfrastructureAudit: async (claim, result) => {
        try {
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
          });
        } finally {
          claimedRows.delete(claim.token);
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
      await this.validations.expireDue(this.now());
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      expired = await this.ticketReturns.reconcile();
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
      await new ImageValidationService(
        this.validations,
        () => this.now(),
        undefined,
        this.options.enabledExecutionMode,
      ).retryBlocked();
    } catch (error: unknown) {
      if (!onValidationFailure) throw error;
      onValidationFailure(error);
    }
    return this.reconcile();
  }
  expireDue(): Promise<number> {
    return this.ticketReturns.expireDue();
  }
  async run(operationId: string): Promise<boolean> {
    const now = this.now();
    const token = (this.options.id ?? randomUUID)();
    const op = await this.store.claimOperation({
      operationId,
      installationId: this.options.installationId,
      epoch: this.options.controllerEpoch ?? 1,
      token,
      now,
    });
    if (
      !op ||
      typeof op.allocation_id !== "string" ||
      typeof op.node_id !== "string"
    )
      return false;
    const provision: boolean = op.kind === "allocation.provision";
    const target: EnvironmentActionTarget = {
      allocationId: op.allocation_id,
      generation: Number(op.generation),
      controlVersion: Number(op.control_version),
    };
    const environment: EnvironmentLifecycleFacts | undefined =
      await this.store.readEnvironmentLifecycle(target.allocationId);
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
        allocationKey: `${this.options.installationId}:${op.allocation_id}`,
        provision,
        desiredPresent: environment.desiredState === "present",
        attemptCount: Number(op.attempt_count),
        requiresCreateJournal: creationJournalRequired(op.result_json),
        createAttemptLimit: createAttemptLimit(executionMode(op.intent_json)),
      },
      {
        hasCreateJournal: () =>
          parseObject(op.result_json).createJournalVersion === 1,
        renew: () =>
          this.store.assertProvisionActive(
            String(op.id),
            token,
            Number(op.version),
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
    op: Row,
    operationId: string,
    token: string,
  ): Promise<void> {
    await this.provision(op, await this.plan(op, operationId), token);
  }

  private async terminateFailedValidation(op: Row): Promise<void> {
    if (typeof op.image_validation_id === "string") {
      await this.validations.terminate(
        op.image_validation_id,
        "execution_failed",
        this.now(),
      );
    }
  }

  /** Explicit operator retry. The reason is persisted in both Operation and Ticket event history. */
  retryFailedOperation(operationId: string, reason: string): Promise<void> {
    return this.store.retryFailedOperation(operationId, reason, this.now());
  }
  private async inspect(plan: ProvisionPlan): Promise<Inspection> {
    return validateExecutionInspection(
      plan,
      await this.options.execution.inspect(plan),
    );
  }

  private async inspectExhaustedProvision(
    op: Row,
    token: string,
  ): Promise<void> {
    const plan = await this.plan(op, stringField(val(op, "id")));
    const subject = operationSubject(op);
    await recoverExhaustedProvision(
      subject.kind === "validation" ? "validation" : "other",
      {
        inspect: () => this.inspect(plan),
        recordObserved: (resources) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.store.unknownCreateEffects(String(op.allocation_id)),
        provisionObserved: () => this.provision(op, plan, token, false),
        terminateValidation: () =>
          subject.kind === "validation"
            ? this.validations.terminate(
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
    op: Row,
    plan: ProvisionPlan,
    token: string,
    allowCreate = true,
  ): Promise<void> {
    const now = this.now();
    const subject = operationSubject(op);
    const mode: string | undefined = executionMode(op.intent_json);
    await executeProvisionLifecycle(
      {
        subject: subject.kind,
        desiredPresent: op.desired_state === "present",
        controlCurrent:
          Number(op.control_version) === Number(op.allocation_control_version),
        beforeDeadline: Number(op.deadline_ms) > now,
        allowCreate,
        containerHealthcheckPending:
          parseObject(op.result_json ?? "{}").awaitedContainerHealthcheck ===
          true,
        requireOwnershipFence: creationJournalRequired(op.result_json),
      },
      {
        begin: async () => {
          if (subject.kind === "tenant")
            await this.beginTicketProvisioning(subject.ticketId, now);
          else if (subject.kind === "validation")
            await this.validations.markRunning(subject.validationId, now);
        },
        inspect: () => this.inspect(plan),
        admissionOpen: () =>
          admissionOpen(this.options.storage, String(op.node_id), this.now()),
        create: async () => {
          await this.options.execution.create(plan, {
            beforeCreate: (effect) =>
              this.store.beforeCreate({
                operationId: String(op.id),
                token,
                operationVersion: Number(op.version),
                effect,
                now: this.now(),
              }),
            assertActive: () =>
              this.store.assertProvisionActive(
                String(op.id),
                token,
                Number(op.version),
                this.now(),
              ),
            recordCreated: (resource) => this.recordResource(op, resource),
          });
        },
        recordObserved: (resources) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.store.unknownCreateEffects(String(op.allocation_id)),
        assertActive: () =>
          this.store.assertProvisionActive(
            String(op.id),
            token,
            Number(op.version),
            this.now(),
          ),
        ready: (inspection) =>
          this.options.execution.ready(plan, inspection.evidence),
        receiptMatches: (resources, receipt) =>
          matchesReadyReceipt(plan, resources, receipt),
        completeInfrastructure: async (receipt, resources) => {
          await this.store.completeInfrastructure({
            op,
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
          await this.validations.completeTest({
            validationId: subject.validationId,
            op,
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
            provisionDeadline: Number(op.deadline_ms),
            operationId: stringField(val(op, "id")),
            token,
            operationVersion: Number(op.version),
            allocationId: stringField(val(op, "allocation_id")),
            generation: Number(op.generation),
            controlVersion: Number(op.control_version),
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
    op: Row,
    objects: readonly OwnedResource[],
  ): Promise<void> {
    for (const item of objects) await this.recordResource(op, item);
  }
  private async recordResource(op: Row, item: OwnedResource): Promise<void> {
    const result = await this.store.recordResource({
      id: item.id,
      allocationId: stringField(val(op, "allocation_id")),
      nodeId: stringField(val(op, "node_id")),
      generation: Number(op.generation),
      kind: item.kind === "storage_reference" ? "volume" : item.kind,
      ownership: item.ownership,
      ownershipJson: JSON.stringify({
        ...item.identity,
        referenceKey: item.referenceKey ?? null,
      }),
      observedAtMs: this.now(),
      detailsJson: JSON.stringify({
        ...item.details,
        contractHash: item.contractHash,
        ...(item.details
          ? {}
          : {
              ...(parseObject(op.intent_json).executionMode === "simulator"
                ? { simulator: true }
                : {}),
              detachedOnly: item.ownership === "reference",
            }),
      }),
    });
    if (result.changes !== 1n)
      throw new Error("Simulator resource ownership journal CAS failed");
  }
  private async plan(op: Row, operationId: string): Promise<ProvisionPlan> {
    const row = await this.store.provisionInputs(
      stringField(val(op, "allocation_id")),
    );
    if (
      !row ||
      typeof row.request_json !== "string" ||
      typeof row.accepted_contract_json !== "string" ||
      typeof row.node_id !== "string" ||
      typeof row.runtime_identity_id !== "string" ||
      typeof row.artifact_ref !== "string" ||
      typeof row.content_digest !== "string"
    )
      throw new Error("Persisted provision inputs are incomplete");
    const subject = operationSubject(op);
    const frozen = parseObject(row.accepted_contract_json);
    const frozenConfig =
      typeof row.frozen_config_json === "string"
        ? parseObject(row.frozen_config_json)
        : {};
    const frozenMode = frozenConfig.executionMode;
    const intentMode = parseObject(op.intent_json).executionMode;
    const validExecutionMode = (value: unknown) =>
      value === "simulator" ||
      value === "portainer" ||
      value === "tart" ||
      value === "hyperv";
    if (
      validExecutionMode(frozenMode) &&
      validExecutionMode(intentMode) &&
      frozenMode !== intentMode
    )
      throw new Error(
        "Frozen execution configuration disagrees with operation intent",
      );
    const executionMode = validExecutionMode(frozenMode)
      ? frozenMode
      : validExecutionMode(intentMode)
        ? intentMode
        : undefined;
    if (!executionMode)
      throw new Error("Persisted provision execution mode is unavailable");
    const entrypointOnly =
      executionMode === "portainer" &&
      supportsContainerEntrypoint(
        parseObject(stringField(val(row, "requirements_json"))),
        parseObject(stringField(val(row, "access_recipe_json"))),
      );
    const platformUbuntu =
      executionMode === "hyperv" &&
      objectValue(
        parseObject(stringField(val(row, "requirements_json"))).bootstrap ?? {},
      ).mechanism === "hyperv-platform-ubuntu-v1";
    const accepted =
      subject.kind === "tenant"
        ? (AcceptedAcquireRequestSchema.parse(
            JSON.parse(row.request_json),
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
    const requirementsRow = parseObject(
      stringField(val(row, "requirements_json")),
    );
    const requirements = objectValue(
      requirementsRow.bootstrap ?? {
        mechanism: "simulator",
        contractVersion: "1",
        identityReset: true,
      },
    );
    const accessRecipe = objectValue(
      parseObject(stringField(val(row, "access_recipe_json"))),
    );
    const selectionHash = stringField(frozen.selectionHash);
    const boundId =
      typeof row.resolved_provision_contract_id === "string"
        ? row.resolved_provision_contract_id
        : null;
    let mounts = decodeProvisionMounts(storage, boundId !== null);
    if (boundId !== null && mounts.length) {
      const bound = await this.store.resolvedContract(boundId);
      mounts = restoreProvisionMounts(
        mounts,
        bound?.storage_bindings_json,
        executionMode,
      );
    }
    const networkContract = decodeProvisionNetwork(network, executionMode);
    const binding = stringField(val(op, "connection_revision_id"));
    let plan = buildProvisionPlan({
      executionMode,
      compute: {
        resources: accepted.resources,
        artifactId: stringField(val(op, "image_artifact_id")),
        artifactRef: row.artifact_ref,
        artifactDigest: row.content_digest,
        guestOS: row.guest_os,
        architecture: row.architecture,
        requirements: requirementsRow,
      },
      plan: {
        deadlineMs: Number(op.deadline_ms),
        runtimeConfig: { ...frozenConfig, executionMode },
        identity: {
          installationId: this.options.installationId,
          allocationId: stringField(val(op, "allocation_id")),
          generation: Number(op.generation),
          operationId,
          purpose: subject.kind,
          controlVersion: Number(op.control_version),
          runtimeIdentityId: row.runtime_identity_id,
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
        nodeId: row.node_id,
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
      plan = withResolvedProvisionMounts(plan, row.node_id, mounts);
    }
    const { id: contractId, contractHash } = plan.resolved;
    if (boundId !== null) {
      const bound = await this.store.resolvedContract(boundId);
      if (
        !bound ||
        bound.contract_hash !== contractHash ||
        bound.selection_hash !== selectionHash ||
        bound.node_id !== row.node_id
      )
        throw new Error("Resolved contract identity mismatch");
      return plan;
    }
    const now = this.now();
    await this.store.bindResolvedContract({
      contractId,
      selectionHash,
      now,
      networkRevisionId: networkContract.revisionId,
      denyRevisionId: stringField(network.platformDenyRevisionId),
      contractHash,
      storageJson: JSON.stringify(mounts.length ? mounts : storage),
      networkJson: JSON.stringify(network),
      allocationId: stringField(val(op, "allocation_id")),
      generation: Number(op.generation),
      controlVersion: Number(op.control_version),
      operationId,
      ownerToken: stringField(val(op, "owner_token")),
    });
    return plan;
  }
  private async cleanup(op: Row, token: string): Promise<void> {
    const createOperation = await this.store.createOperation(
      stringField(val(op, "allocation_id")),
    );
    let baseCleanupPlan: ProvisionPlan | undefined;
    const loadBaseCleanupPlan = async (): Promise<ProvisionPlan> => {
      if (baseCleanupPlan) return baseCleanupPlan;
      if (!createOperation)
        throw new Error("Cleanup create intent is unavailable");
      const plan = await this.plan(op, stringField(val(createOperation, "id")));
      baseCleanupPlan = {
        ...plan,
        deadlineMs: this.now() + 30_000,
        executionPhase: "cleanup",
        cleanupAuthorization: {
          cleanupOperationId: stringField(val(op, "id")),
          createOperationId: stringField(val(createOperation, "id")),
          ownerToken: token,
          operationVersion: Number(op.version),
        },
      };
      return baseCleanupPlan;
    };
    const recovery = await recoverCleanup(
      {
        create: createOperation
          ? {
              state: cleanupCreateState(createOperation.state),
              attemptCount: Number(createOperation.attempt_count),
              leaseExpiresAtMs: Number(createOperation.locked_until_ms),
              hasResolvedContract:
                typeof op.resolved_provision_contract_id === "string",
            }
          : undefined,
      },
      {
        now: this.now.bind(this),
        createPlan: loadBaseCleanupPlan,
        journaledResources: async (plan) => {
          const rows = await this.store.cleanupResources(
            stringField(val(op, "allocation_id")),
            Number(op.generation),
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
          this.store.unknownCreateEffects(
            stringField(val(op, "allocation_id")),
          ),
        destroy: this.options.execution.destroy.bind(this.options.execution),
        defer: (reason) => this.defer(op, token, reason),
      },
    );
    if (recovery.state === "deferred") return;
    const completed: boolean = await completeReturn(
      {
        readEnvironmentLifecycle: this.store.readEnvironmentLifecycle.bind(
          this.store,
        ),
        unknownCreateEffects: this.store.unknownCreateEffects.bind(this.store),
        finishCleanup: this.finishEnvironmentCleanup.bind(this),
      },
      {
        cleanupEvidence: recovery.evidence,
        operationId: stringField(val(op, "id")),
        allocationId: stringField(val(op, "allocation_id")),
        generation: Number(op.generation),
        ticketId: typeof op.ticket_id === "string" ? op.ticket_id : null,
        ...(typeof op.image_validation_id === "string"
          ? { validationId: op.image_validation_id }
          : {}),
        token,
        operationVersion: Number(op.version),
        controlVersion: Number(op.control_version),
      },
      this.clock,
    );
    if (!completed)
      await this.defer(op, token, "create_effect_outcome_unknown");
  }
  private async defer(
    op: Row,
    token: string,
    diagnostic = "operation_not_ready",
    failure?: ExecutionFailure,
    healthDeadline?: number,
  ): Promise<void> {
    const now = this.now();
    const attempt = Number(op.attempt_count);
    await this.store.deferOperation({
      operationId: stringField(val(op, "id")),
      allocationId: stringField(val(op, "allocation_id")),
      ticketId: typeof op.ticket_id === "string" ? op.ticket_id : null,
      ...(typeof op.image_validation_id === "string"
        ? { validationId: op.image_validation_id }
        : {}),
      controlVersion: Number(op.control_version),
      token,
      operationVersion: Number(op.version),
      attempt,
      now,
      diagnostic,
      ...(healthDeadline === undefined ? {} : { healthDeadline }),
      ...(failure &&
      parseObject(op.result_json ?? "{}").firstExecutionFailure === undefined
        ? {
            firstExecutionFailure: {
              ...failure,
              ...(failure.provider === "runtime" && failure.operationId
                ? { runtimeOperationId: failure.operationId }
                : {}),
              operationId: String(op.id),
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
function creationJournalRequired(result: unknown): boolean {
  const requirement: unknown = parseObject(
    result ?? "{}",
  ).requiresCreateJournal;
  return requirement === 1 || requirement === true;
}

function executionMode(value: unknown): string | undefined {
  const mode = parseObject(value).executionMode;
  return typeof mode === "string" ? mode : undefined;
}

function cleanupCreateState(
  value: unknown,
): "planned" | "unknown" | "running" | "succeeded" | "failed" | "cancelled" {
  if (
    value === "planned" ||
    value === "unknown" ||
    value === "running" ||
    value === "succeeded" ||
    value === "failed" ||
    value === "cancelled"
  )
    return value;
  throw new Error("Persisted create intent state is invalid");
}

function classifyAttemptFailure(
  op: Row,
  error: unknown,
): AllocationAttemptFailure {
  if (
    error instanceof PortainerValidationHealthError &&
    op.kind === "allocation.provision" &&
    typeof op.image_validation_id === "string"
  ) {
    if (error.pending) {
      return {
        diagnostic: "container_healthcheck_pending",
        waitUntil: Number(op.deadline_ms),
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

function operationSubject(op: Row): OperationSubject {
  if (op.purpose === "tenant" && typeof op.ticket_id === "string")
    return { kind: "tenant", ticketId: op.ticket_id };
  if (op.purpose === "validation" && typeof op.image_validation_id === "string")
    return { kind: "validation", validationId: op.image_validation_id };
  if (op.purpose === "infrastructure") return { kind: "infrastructure" };
  throw new Error("Operation allocation subject is invalid");
}
function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") throw new Error("Invalid persisted contract");
  const parsed: unknown = JSON.parse(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Invalid persisted contract");
  return parsed as Record<string, unknown>;
}
function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`Invalid persisted object (${typeof value})`);
  return value as Record<string, unknown>;
}
function val(row: Row, field: string): string | number | bigint | null {
  return row[field] ?? null;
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
function journaledOwnedResource(plan: ProvisionPlan, row: Row): OwnedResource {
  const id = stringField(val(row, "id"));
  const kind = stringField(val(row, "kind"));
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
  const ownershipJson = parseObject(stringField(val(row, "ownership_json")));
  const identity = ownershipJson as unknown as ProvisionPlan["identity"];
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
  const details = parseObject(stringField(val(row, "details_json")));
  return {
    id,
    kind: kind as OwnedResource["kind"],
    ownership: "owned",
    ...(typeof ownershipJson.referenceKey === "string"
      ? { referenceKey: ownershipJson.referenceKey }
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
