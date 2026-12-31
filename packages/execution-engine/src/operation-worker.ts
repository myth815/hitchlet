import { EngineWorkQueue, type EngineWork } from "./engine-work-queue.js";
import { randomUUID } from "node:crypto";
import {
  EnvironmentLifecycleAction,
  type EnvironmentActionTarget,
  type EnvironmentLifecycleFacts,
} from "@hitchlet/contracts/environment-lifecycle";
import type { ExecutionFailure } from "@hitchlet/contracts/internal";
import type { EnvironmentDeliveryPort } from "@hitchlet/contracts/lease-environment";
import type { LostAllocation } from "@hitchlet/contracts/ticket-return";
import {
  completeReturn,
  matchesReadyReceipt,
  readReturnRetention,
  readStorageReturnReceipt,
  recoverCleanup,
  type CleanupCompletion,
  type CleanupRecoveryResult,
  type CleanupReturnProgress,
  type ReturnRetention,
  type StorageReturnFence,
  type StorageReturnPort,
  type StorageReturnProgress,
  type StorageReturnReceipt,
} from "@hitchlet/environment-lifecycle";
import { Environment } from "@hitchlet/environments";
import type {
  ClaimedOperation,
  CleanupReceipt,
  CreateEffect,
  JournaledResource,
  ProvisionAttemptFacts,
  ExecutionPort,
  Inspection,
  InventoryEvidence,
  OwnedResource,
  ProvisionPlan,
  ProjectEndpoint,
  GuestNetwork,
  ReadyReceipt,
} from "@hitchlet/execution-contract";
import { FrozenProvisionPlanner } from "./frozen-provision-planner.js";
import { validateExecutionInspection } from "./inspection.js";
import {
  AllocationCreateCalls,
  executeAllocationAttempt,
  recoverExhaustedProvision,
  withOperationClaim,
  type AllocationAttemptFailure,
} from "./operation-attempt.js";
import {
  creationJournalRequired,
  executionMode,
  journaledOwnedResource,
  operationSubject,
  type OperationSubject,
} from "./operation-evidence.js";
import { OperationRecovery } from "./operation-recovery.js";
import { classifyAttemptFailure, type ProviderFailureEvidence } from "./operation-failure.js";
import type { ExecutionImageValidations, OperationWorkerStore } from "./operation-store.js";
import { AllocationIntegrityAuditPass } from "./allocation-integrity-audit.js";
import { executeProvisionLifecycle, type ProvisionLifecycleEffects } from "./provision-lifecycle.js";

/** Network member transitions driven by the same execution claim. */
export interface ExecutionNetworkAttachments
{
  /**
   * Reserves the original Linux guest's membership before access is delivered.
   * @param ticketId - Original applicant Ticket.
   * @param nodeId - Selected execution node.
   * @param vm - Journaled native VM under this operation.
   * @returns The guest's original enrollment or no project for an ordinary VM.
   */
  guestNetwork?(ticketId: string, nodeId: string, vm: OwnedResource): Promise<GuestNetwork | undefined>;
  /**
   * Resolves an endpoint for a filtered project before creating the workload.
   * @param ticketId - Original applicant Ticket.
   * @param nodeId - Selected execution node.
   * @param target - Namespace layout from the frozen recipe, before reservation.
   * @returns Internal endpoint authority when configured.
   */
  endpoint?(ticketId: string, nodeId: string, target?: "workload" | "group"): Promise<ProjectEndpoint | undefined>;

  /**
   * Distinguishes local endpoint teardown from native route withdrawal.
   * @param ticketId - Original applicant Ticket.
   * @returns Whether local isolation precedes remote withdrawal.
   */
  endpointMember?(ticketId: string): Promise<boolean>;

  /**
   * Resolves ingress only for a reserved project member on an eligible bridge.
   * @param ticketId - Original applicant Ticket.
   * @param nodeId - Selected execution node.
   * @returns Dedicated local routing interface when explicitly enabled.
   */
  bridgeIngress?(ticketId: string, nodeId: string): Promise<string | undefined>;

  /**
   * Applies the requested member attachment before the environment is delivered.
   * @param ticketId - Original consumer Ticket.
   * @param nodeId - Selected execution node.
   * @param resources - Verified workload objects.
   * @param active - Original operation ownership fence.
   */
  attach(ticketId: string, nodeId: string, resources: readonly OwnedResource[], active: () => Promise<void>): Promise<void>;

  /**
   * Confirms that the member is absent before the native address can be reused.
   * @param ticketId - Original consumer Ticket.
   */
  detach(ticketId: string): Promise<void>;

  /**
   * Settles network resources whose final member was returned.
   */
  reconcile(): Promise<void>;
}

/** Runtime and identity used by the durable execution worker. */
export interface OperationWorkerOptions
{
  /** Installed native execution provider. */
  readonly execution: ExecutionPort;
  /** Additional managed network scope for explicitly attached leases. */
  readonly networkAttachments?: ExecutionNetworkAttachments;
  /** Installed Storage capability for tenant returns with a frozen retention selection. */
  readonly storageReturn?: StorageReturnPort;
  /**
   * Reads whether this claimed VM allocation still owns a prepared Registry staging cleanup.
   * @param operation - Original claimed cleanup operation.
   * @returns Whether an exact native stage still needs cleanup.
   */
  readonly hasPendingVmStageCleanup?: (operation: ClaimedOperation) => Promise<boolean>;
  /** Controller installation bound to each operation. */
  readonly installationId: string;
  /** Running controller epoch; defaults to the initial epoch. */
  readonly controllerEpoch?: number;
  /**
   * Clock for durable execution deadlines.
   * @returns Controller time in epoch milliseconds.
   */
  readonly now?: () => number;
  /**
   * Source of claim tokens for this installation.
   * @returns A fresh token for each claim.
   */
  readonly id?: () => string;
  /** Shared in-process guard, where workers use the same installation. */
  readonly createCalls?: AllocationCreateCalls;
  /** When installed, this lane owns cleanup and cancels its I/O during Controller shutdown. */
  readonly cleanupLane?: AbortSignal;
  /** When set, the independent integrity lane owns observation and shutdown. */
  readonly integrityLane?: AbortSignal;
  /** Maximum concurrent provider calls in each per-Engine work queue. */
  readonly engineIoConcurrency?: number | undefined;
  /** Optional execution slots for independent native audit reads. */
  readonly observations?: import("@hitchlet/contracts/observation-execution").ObservationExecution;
  /**
   * Receives measured timings for a Hyper-V tenant delivery.
   * @param event - Completed timing stage.
   */
  readonly observeHyperVTiming?: (event: HyperVProvisionTiming) => void;
}

/** A timed stage of the original Hyper-V tenant delivery. */
interface HyperVProvisionTiming
{
  /** Stage timed by the Controller. Provider and Runtime timings can be nested inside it. */
  readonly hypervTiming: "controller.claim" | "controller.plan" | "controller.inventory" | "controller.create" | "controller.ready" | "controller.handoff";
  /** Original durable ticket, used to correlate the consumer request. */
  readonly ticket: string;
  /** Original durable provision operation. */
  readonly operation: string;
  /** Current attempt of the same operation. */
  readonly attempt: number;
  /** Time the stage started, expressed as an ISO timestamp. */
  readonly at: string;
  /** Wall-clock duration as measured by a monotonic clock, in milliseconds. */
  readonly ms: number;
}

/** Cross-domain effects composed by the application with its atomic transactions. */
export interface OperationLifecycle
{
  /** Environment-authorized delivery of an original Ticket. */
  readonly delivery: EnvironmentDeliveryPort<ReadyReceipt, OwnedResource>;

  /**
   * Records that the environment reserved for a Ticket entered provisioning.
   * @param ticketId - Original Ticket from the claimed operation.
   * @param now - Time of the worker's original attempt.
   */
  beginTenantProvisioning(ticketId: string, now: number): Promise<void>;

  /**
   * Commits verified physical return and the associated lifecycle writes.
   * @param input - Native absence evidence and the original operation's fence.
   */
  finishEnvironmentCleanup(input: CleanupCompletion): Promise<void>;

  /**
   * Forwards verified loss to the Ticket owner.
   * @param input - Original Ticket and audit identity.
   */
  reportResourceLost(input: LostAllocation): Promise<void>;
}

/** Durable execution dependencies selected by the application. */
export interface OperationWorkerDependencies
{
  /** Persistence of the original operation and its provider evidence. */
  readonly store: OperationWorkerStore;
  /** Image qualification effects owned by the Images module. */
  readonly validations: ExecutionImageValidations;
  /** Cross-domain delivery and return effects. */
  readonly lifecycle: OperationLifecycle;

  /**
   * Checks dynamic admission before a new provider side effect.
   * @param nodeId - Original selected node.
   * @param now - Current controller time.
   * @returns Whether this node still admits work.
   */
  canAdmit(nodeId: string, now: number): Promise<boolean>;

  /**
   * Reads the registered provider's attempt policy.
   * @param mode - Mode frozen with the original request.
   * @returns Attempt limit, or null when ownership recovery controls attempts.
   */
  createAttemptLimit(mode: unknown): number | null;

  /**
   * Translates native error classes into safe provider evidence.
   * @param error - Error reported by the native operation.
   * @returns Normalized evidence, if the provider supplied it.
   */
  providerFailure(error: unknown): ProviderFailureEvidence | undefined;
}

/** Claims and recovers durable operations without choosing storage or provider implementations. */
export class OperationWorker
{
  /**
   * Clock used by operation steps.
   * @returns Controller time in epoch milliseconds.
   */
  private readonly clock: () => number;
  /** Guards external create calls in this controller process. */
  private readonly createCalls: AllocationCreateCalls;
  /** Reuses the frozen plan for provision, audit and cleanup. */
  private readonly planner: FrozenProvisionPlanner;
  /** Provider operations in the main execution lane, including cleanup when it owns both. */
  private readonly provisions: EngineWorkQueue;
  /** Verified return has its own slots so a pending create cannot monopolize cleanup. */
  private readonly cleanups: EngineWorkQueue;
  /** Tracks audits across overlapping periodic scans. */
  private readonly audits: EngineWorkQueue;

  /**
   * Connects the worker to its frozen inputs and lifecycle effects.
   * @param options - Execution adapter, identity, and runtime settings.
   * @param dependencies - Durable operations and cross-domain effects.
   */
  public constructor(
    private readonly options: OperationWorkerOptions,
    private readonly dependencies: OperationWorkerDependencies,
  )
  {
    this.clock = options.now ?? Date.now;
    this.provisions = new EngineWorkQueue(options.engineIoConcurrency);
    this.cleanups = new EngineWorkQueue(options.engineIoConcurrency);
    this.audits = new EngineWorkQueue(options.observations?.capacity ?? options.engineIoConcurrency, options.observations !== undefined);
    this.createCalls = options.createCalls ?? new AllocationCreateCalls();
    this.planner = new FrozenProvisionPlanner(
      dependencies.store,
      options.installationId,
      this.clock,
      options.execution.resolveMounts?.bind(options.execution),
    );
  }

  /**
   * Reads the current clock used by operation fences.
   * @returns Controller time in epoch milliseconds.
   */
  private now(): number
  {
    return this.clock();
  }

  /**
   * Runs due original operations and audits previously delivered allocations.
   * @returns The number of operations and audits processed.
   */
  public async reconcile(): Promise<number>
  {
    const worked: number = await this.reconcileOperations();
    return this.options.integrityLane ? worked + await this.reconcileIntegrityAudits() : worked;
  }

  /**
   * Advances durable native operations independently of background integrity sampling.
   * @returns Number of claimed operations.
   */
  public async reconcileOperations(): Promise<number>
  {
    const due: readonly EngineWork[] = await this.dependencies.store.dueAllocationWork(
      this.options.installationId, this.options.controllerEpoch ?? 1, this.now(),
      this.options.cleanupLane ? "allocation.provision" : null,
    );
    const worked: number = await this.provisions.run(due,
      async (operation: EngineWork) => this.options.cleanupLane?.aborted ? 0 : Number(await this.run(operation.operationId)),
      "Allocation operation reconciliation failed",
    );
    return this.options.integrityLane ? worked : worked + await this.reconcileIntegrityAudits();
  }

  /**
   * Runs a complete maintenance pass for callers without a background network loop.
   * @returns The number of claimed original cleanups.
   */
  public async reconcileCleanupLane(): Promise<number>
  {
    const processed: number = await this.reconcileAllocationCleanup();
    await this.options.networkAttachments?.reconcile();
    return processed;
  }

  /**
   * Advances allocation cleanups, including any route withdrawal required for safe address reuse.
   * @returns The number of claimed original cleanups.
   */
  public async reconcileAllocationCleanup(): Promise<number>
  {
    const due: readonly EngineWork[] = await this.dependencies.store.dueAllocationWork(
      this.options.installationId, this.options.controllerEpoch ?? 1, this.now(), "allocation.cleanup",
    );
    return this.cleanups.run(due,
      async (operation: EngineWork) => this.options.cleanupLane?.aborted ? 0 : Number(await this.run(operation.operationId)),
      "Allocation cleanup reconciliation failed",
    );
  }
  /**
   * Reconciles integrity in a separate pass whose tokens cannot leak between scans.
   * @returns The number of integrity audits processed.
   */
  public reconcileIntegrityAudits(): Promise<number>
  {
    const pass: AllocationIntegrityAuditPass = new AllocationIntegrityAuditPass(
      this.dependencies.store,
      this.planner,
      this.options.controllerEpoch ?? 1,
      this.options.id ?? randomUUID,
      this.clock,
      this.inspect.bind(this),
      this.dependencies.lifecycle.reportResourceLost.bind(this.dependencies.lifecycle),
      this.options.integrityLane,
      this.options.observations,
      this.audits,
      this.options.networkAttachments?.endpoint?.bind(this.options.networkAttachments),
      this.options.networkAttachments?.attach.bind(this.options.networkAttachments),
    );
    return pass.reconcile();
  }

  /**
   * Claims an original operation and dispatches provision or cleanup under its current fence.
   * @param operationId - Durable operation identity.
   * @returns Whether this call acquired the operation.
   */
  public async run(operationId: string): Promise<boolean>
  {
    const now: number = this.now();
    const claimStart: number = this.options.observeHyperVTiming ? performance.now() : 0;
    const token: string = (this.options.id ?? randomUUID)();
    const op: ClaimedOperation | undefined = await this.dependencies.store.claimOperation({
      operationId,
      installationId: this.options.installationId,
      epoch: this.options.controllerEpoch ?? 1,
      token,
      now,
    });
    if (!op)
    {
      return false;
    }
    this.provisionTiming(op, "controller.claim", now, claimStart);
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
    )
    {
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
        renewWhileProvisioning: op.deadlineMs === null && executionMode(op.intent) !== "simulator",
        createAttemptLimit: this.dependencies.createAttemptLimit(executionMode(op.intent)),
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
        cleanup: async () =>
        {
          const mode: string | undefined = executionMode(op.intent);
          const vmStage: boolean = (mode === "hyperv" || mode === "tart") && op.purpose === "tenant" &&
            await this.options.hasPendingVmStageCleanup?.(op) === true;
          if (mode !== "docker" && op.intent.saveOperationId == null && !vmStage)
          {
            return this.cleanup(op, token);
          }
          const renew: () => Promise<number> = (): Promise<number> =>
            this.dependencies.store.renewCleanupClaim(op.id, token, op.version, this.now());
          return withOperationClaim(renew, (signal: AbortSignal) => this.cleanup(op, token, { renew, signal }), this.options.cleanupLane);
        },
        defer: this.defer.bind(this, op, token),
        classifyFailure: (error: unknown): AllocationAttemptFailure => classifyAttemptFailure(op, this.dependencies.providerFailure(error)),
        terminateValidation: this.terminateFailedValidation.bind(this, op),
      },
    );
    return true;
  }

  /**
   * Resolves frozen inputs and starts the originally claimed provision.
   * @param op - Claimed operation.
   * @param operationId - Original provision identity.
   * @param token - Current owner token.
   * @param signal - Cancellation of the original provision.
   */
  private async provisionClaimed(
    op: ClaimedOperation,
    operationId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<void>
  {
    const plan: ProvisionPlan = await this.timeProvision(op, "controller.plan", () =>
      this.provisionPlan(op, operationId, token, signal));
    await this.provision(op, plan, token);
  }

  /** Times one effect without changing its result or recovery behavior.
   * @param op - Original operation with its current fence.
   * @param step - Controller stage being measured.
   * @param work - The original effect.
   * @returns The result of the original effect.
   */
  private timeProvision<T>(
    op: ClaimedOperation,
    step: HyperVProvisionTiming["hypervTiming"],
    work: () => Promise<T>,
  ): Promise<T>
  {
    if (!this.options.observeHyperVTiming || op.ticketId === null || executionMode(op.intent) !== "hyperv")
    {
      return work();
    }
    const at: number = this.now();
    const start: number = performance.now();
    return work().finally(this.provisionTiming.bind(this, op, step, at, start));
  }

  /** Emits identifiers and duration only, independently of the operation result.
   * @param op - Original operation.
   * @param step - Measured stage.
   * @param at - Controller time when the stage began.
   * @param start - Same instant on the monotonic clock.
   */
  private provisionTiming(op: ClaimedOperation, step: HyperVProvisionTiming["hypervTiming"], at: number, start: number): void
  {
    if (this.options.observeHyperVTiming && op.kind === "allocation.provision"
      && op.ticketId !== null && executionMode(op.intent) === "hyperv")
    {
      try
      {
        this.options.observeHyperVTiming({
          hypervTiming: step, ticket: op.ticketId, operation: op.id, attempt: op.attemptCount,
          at: new Date(at).toISOString(), ms: Math.round(performance.now() - start),
        });
      }
      catch
      {
        // Timing output has no authority over the durable operation.
      }
    }
  }

  /**
   * Resolves the frozen plan and, when installed, its current renewable ownership.
   * @param op - Claimed operation.
   * @param operationId - Original provision identity.
   * @param token - Current owner token.
   * @param signal - Cancellation of the original provision.
   * @returns Plan with the current provision claim when available.
   */
  private async provisionPlan(op: ClaimedOperation, operationId: string, token: string, signal?: AbortSignal): Promise<ProvisionPlan>
  {
    const plan: ProvisionPlan = await this.planner.resolve(op, operationId);
    return signal ? {...plan, provisionClaim: {
      signal, renew: () => this.dependencies.store.assertProvisionActive(op.id, token, op.version, this.now()),
    }} : plan;
  }

  /**
   * Reports a native qualification failure to the Images owner.
   * @param op - Operation whose qualification can be terminated.
   */
  private async terminateFailedValidation(op: ClaimedOperation): Promise<void>
  {
    if (typeof op.validationId === "string")
    {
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
  public async retryFailedOperation(
    operationId: string,
    reason: string,
  ): Promise<void>
  {
    if (
      !(await OperationRecovery.retry(
        this.dependencies.store,
        operationId,
        reason,
        this.now(),
      ))
    )
    {
      throw new Error("Failed allocation operation was not found");
    }
  }
  /**
   * Observes the original plan and rejects incompatible provider evidence.
   * @param plan - Immutable plan for the allocation.
   * @returns Validated provider observations.
   */
  private async inspect(plan: ProvisionPlan): Promise<Inspection>
  {
    return validateExecutionInspection(
      plan,
      await this.options.execution.inspect(plan),
    );
  }

  /**
   * Reconciles a provision that reached its normal attempt limit by observing native resources.
   * @param op - Claimed operation.
   * @param token - Current owner token.
   * @param signal - Cancellation of the original inspection.
   */
  private async inspectExhaustedProvision(
    op: ClaimedOperation,
    token: string,
    signal?: AbortSignal,
  ): Promise<void>
  {
    const plan: ProvisionPlan = await this.provisionPlan(op, op.id, token, signal);
    const subject: OperationSubject = operationSubject(op);
    await recoverExhaustedProvision(
      subject.kind === "validation" ? "validation" : "other",
      {
        inspect: () => this.inspect(plan),
        recordObserved: (resources: readonly OwnedResource[]) => this.recordObjects(op, resources),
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
        defer: (reason: string) => this.defer(op, token, reason),
      },
    );
  }
  /**
   * Executes the original provision and hands verified evidence to the correct delivery owner.
   * @param op - Claimed operation.
   * @param plan - Immutable plan for the original allocation.
   * @param token - Current owner token.
   * @param allowCreate - Whether this attempt may issue another create call.
   */
  private async provision(
    op: ClaimedOperation,
    plan: ProvisionPlan,
    token: string,
    allowCreate: boolean = true,
  ): Promise<void>
  {
    const now: number = this.now();
    const subject: OperationSubject = operationSubject(op);
    const mode: string | undefined = executionMode(op.intent);
    const create: ProvisionLifecycleEffects["create"] = async (inspection: Inspection): Promise<Inspection | void> =>
    {
      let inventory: InventoryEvidence | undefined;
      const reportCreateInventory: (evidence: InventoryEvidence) => void = (evidence: InventoryEvidence): void =>
      {
        inventory = evidence;
      };
      const attachments: ExecutionNetworkAttachments | undefined = this.options.networkAttachments;
      await this.options.execution.create(plan, {
        ...(subject.kind === "tenant" && attachments?.guestNetwork
          ? {
              guestNetwork: async (vm: OwnedResource): Promise<GuestNetwork | undefined> =>
                attachments.guestNetwork?.(subject.ticketId, op.nodeId, vm),
            }
          : {}),
        ...(subject.kind === "tenant" && attachments?.endpoint
          ? {
              endpoint: async (): Promise<ProjectEndpoint | undefined> => attachments.endpoint?.(
                subject.ticketId, op.nodeId, plan.containerGroup ? "group" : "workload",
              ),
            }
          : {}),
        ...(subject.kind === "tenant" && attachments?.bridgeIngress
          ? { bridgeIngress: async (): Promise<string | undefined> => attachments.bridgeIngress?.(subject.ticketId, op.nodeId) }
          : {}),
        ...(op.result.restartExistingDocker === true && { restartExisting: true }),
        ...(op.attemptCount === 1 && inspection.presence === "absent"
          ? { initialAbsence: inspection.evidence }
          : {}),
        beforeCreate: (effect: CreateEffect) =>
          this.dependencies.store.beforeCreate({
            operationId: op.id,
            token,
            operationVersion: op.version,
            effect,
            now: this.now(),
          }),
        assertActive: async () =>
          void await this.dependencies.store.assertProvisionActive(
            op.id,
            token,
            op.version,
            this.now(),
          ),
        recordCreated: (resource: OwnedResource) => this.recordResource(op, resource),
        reportCreateInventory,
      });
      if (inventory)
      {
        return validateExecutionInspection(plan, { presence: "present", evidence: inventory });
      }
    };
    const completeTenant: ProvisionLifecycleEffects["completeTenant"] = async (receipt: ReadyReceipt, resources: readonly OwnedResource[]): Promise<boolean> =>
    {
      if (subject.kind !== "tenant")
      {
        throw new Error("Tenant subject changed during provision");
      }
      await this.options.networkAttachments?.attach(
        subject.ticketId, op.nodeId, resources,
        async (): Promise<void> => void await this.dependencies.store.assertProvisionActive(op.id, token, op.version, this.now()),
      );
      return this.dependencies.lifecycle.delivery.confirm({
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
    };
    await executeProvisionLifecycle(
      {
        subject: subject.kind,
        managedHyperVUbuntu: op.intent.managedHyperVUbuntu === true,
        desiredPresent: op.desiredState === "present",
        controlCurrent: op.controlVersion === op.allocationControlVersion,
        beforeDeadline: op.deadlineMs === null || op.deadlineMs > now,
        allowCreate,
        restartExisting: op.result.restartExistingDocker === true,
        containerReadinessPending: op.result.restartExistingDocker !== true &&
          (op.result.awaitedDockerReadiness === true || op.result.awaitedContainerHealthcheck === true),
        requireOwnershipFence: creationJournalRequired(op.result),
      },
      {
        begin: async () =>
        {
          if (subject.kind === "tenant")
          {
            await this.dependencies.lifecycle.beginTenantProvisioning(subject.ticketId, now);
          }
          else if (subject.kind === "validation")
          {
            await this.dependencies.validations.markRunning(
              subject.validationId,
              now,
            );
          }
        },
        inspect: () => this.timeProvision(op, "controller.inventory", () => this.inspect(plan)),
        admissionOpen: () => this.dependencies.canAdmit(op.nodeId, this.now()),
        create: (inspection: Inspection) =>
          this.timeProvision(op, "controller.create", create.bind(undefined, inspection)),
        recordObserved: (resources: readonly OwnedResource[]) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.dependencies.store.unknownCreateEffects(op.allocationId),
        assertActive: async () =>
          void await this.dependencies.store.assertProvisionActive(
            op.id,
            token,
            op.version,
            this.now(),
          ),
        ready: (inspection: Parameters<ProvisionLifecycleEffects["ready"]>[0]) =>
          this.timeProvision(op, "controller.ready", () => this.options.execution.ready(plan, inspection.evidence)),
        receiptMatches: (resources: readonly OwnedResource[], receipt: ReadyReceipt) =>
          matchesReadyReceipt(plan, resources, receipt),
        completeInfrastructure: async (receipt: ReadyReceipt, resources: readonly OwnedResource[]) =>
        {
          await this.dependencies.store.completeInfrastructure({
            claim: op,
            token,
            receipt,
            objects: resources,
            contractId: plan.resolved.id,
            now: this.now(),
          });
        },
        completeValidation: async (receipt: ReadyReceipt, resources: readonly OwnedResource[]) =>
        {
          if (subject.kind !== "validation")
          {
            throw new Error("Validation subject changed during provision");
          }
          await this.dependencies.validations.completeTest({
            validationId: subject.validationId,
            claim: op,
            token,
            receipt,
            objects: resources,
            now: this.now(),
          });
        },
        completeTenant: (receipt: ReadyReceipt, resources: readonly OwnedResource[]) =>
          this.timeProvision(op, "controller.handoff", completeTenant.bind(undefined, receipt, resources)),
        defer: (reason: string | undefined) => this.defer(op, token, reason),
      },
    );
  }
  /**
   * Adds verified provider objects to the original allocation journal.
   * @param op - Operations claim.
   * @param objects - Observed resources.
   */
  private async recordObjects(
    op: ClaimedOperation,
    objects: readonly OwnedResource[],
  ): Promise<void>
  {
    for (const item of objects)
    {
      await this.recordResource(op, item);
    }
  }
  /**
   * Records one verified native resource under the original operation context.
   * @param op - Claimed operation.
   * @param item - Provider evidence for the resource.
   */
  private async recordResource(
    op: ClaimedOperation,
    item: OwnedResource,
  ): Promise<void>
  {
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
      ...(op.kind === "allocation.cleanup" && op.ownerToken !== null
        ? { cleanupClaim: { operationId: op.id, token: op.ownerToken, version: op.version } }
        : {}),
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
  /**
   * Recovers cleanup by inspecting only the original allocation and its known effects.
   * @param op - Claimed cleanup operation.
   * @param token - Current owner token.
   * @param liveClaim - Renewable ownership used for native cleanup and Storage handoff.
   */
  private async cleanup(
    op: ClaimedOperation,
    token: string,
    liveClaim?: NonNullable<ProvisionPlan["cleanupAuthorization"]>["liveClaim"],
  ): Promise<void>
  {
    const subject: OperationSubject = operationSubject(op);
    const retention: ReturnRetention | undefined = readReturnRetention(op.intent.retention, op.intent.retainExecution === true);
    if (retention && subject.kind !== "tenant")
    {
      throw new Error("Retention requires a tenant Ticket");
    }
    const storageFence: StorageReturnFence | undefined = subject.kind === "tenant" &&
        typeof op.intent.saveOperationId === "string" && typeof op.intent.returnLeaseId === "string" &&
        typeof op.intent.saveControlVersion === "number"
      ? { operationId: op.intent.saveOperationId, leaseId: op.intent.returnLeaseId, ticketId: subject.ticketId,
          allocationId: op.allocationId, generation: op.generation, controlVersion: op.intent.saveControlVersion }
      : undefined;
    const saveCheckoutId: string | undefined = typeof op.intent.saveCheckoutId === "string" ? op.intent.saveCheckoutId : undefined;
    const returnHandoff: StorageReturnReceipt | undefined = retention && storageFence && op.result.returnHandoff != null
      ? readStorageReturnReceipt(op.result.returnHandoff, retention, storageFence.operationId, saveCheckoutId)
      : undefined;
    const storageReturn: StorageReturnPort | undefined = this.options.storageReturn;
    const confirmReturnOwner: () => Promise<void> = async (): Promise<void> =>
    {
      liveClaim?.signal.throwIfAborted();
      if (retention)
      {
        await liveClaim?.renew();
      }
    };
    const endpoint: boolean = subject.kind === "tenant" &&
      await this.options.networkAttachments?.endpointMember?.(subject.ticketId) === true;
    // Docker keeps the subnet reserved while its empty bridge exists. A
    // disconnected route API must not keep the old application running.
    let routeTicket: string | undefined = subject.kind === "tenant" && !endpoint ? subject.ticketId : undefined;
    const withdrawRoute: () => Promise<void> = async (): Promise<void> =>
    {
      if (routeTicket !== undefined)
      {
        liveClaim?.signal.throwIfAborted();
        await this.options.networkAttachments?.detach(routeTicket);
        routeTicket = undefined;
      }
    };
    const createOperation: ProvisionAttemptFacts | undefined = await this.dependencies.store.createOperation(
      op.allocationId,
    );
    let baseCleanupPlan: ProvisionPlan | undefined;
    const loadBaseCleanupPlan: () => Promise<ProvisionPlan> = async (): Promise<ProvisionPlan> =>
    {
      if (baseCleanupPlan)
      {
        return baseCleanupPlan;
      }
      if (!createOperation)
      {
        throw new Error("Cleanup create intent is unavailable");
      }
      const plan: ProvisionPlan = await this.planner.resolve(op, createOperation.id);
      baseCleanupPlan = {
        ...plan,
        deadlineMs: liveClaim ? await liveClaim.renew() : this.now() + 30_000,
        executionPhase: "cleanup",
        cleanupAuthorization: {
          cleanupOperationId: op.id,
          createOperationId: createOperation.id,
          ownerToken: token,
          operationVersion: op.version,
          ...(liveClaim && { liveClaim }),
        },
      };
      return baseCleanupPlan;
    };
    const journaledResources: (plan: ProvisionPlan) => Promise<readonly OwnedResource[]> = async (plan: ProvisionPlan): Promise<readonly OwnedResource[]> =>
    {
      const rows: readonly JournaledResource[] = await this.dependencies.store.cleanupResources(op.allocationId, op.generation);
      return rows.map((row: JournaledResource) => journaledOwnedResource(plan, row));
    };
    // Replacement starts only after both originals are gone. No candidate
    // may start before both receipts commit. Preserve a late, stopped object
    // until the next inspection can record its ID and settle the unknown POST.
    const missingReplacementReceipt: (resources: readonly OwnedResource[]) => boolean = (resources: readonly OwnedResource[]): boolean =>
      resources.some(({kind, ownership, details}: OwnedResource) =>
        kind === "container" && ownership === "owned" && typeof details?.projectReplacementId === "string" &&
        (!details.projectPeerId || !details.projectWireId));
    const revokeStop: (plan: ProvisionPlan) => Promise<void> = async (plan: ProvisionPlan): Promise<void> =>
    {
      // An uncertain initial inspection also requests containment, before
      // recoverCleanup normally checks the create journal. Refresh after the
      // unknown check so concurrent receipts can authorize normal revocation.
      if (endpoint && missingReplacementReceipt(plan.cleanupResources ?? []))
      {
        const unknown: boolean = await this.dependencies.store.unknownCreateEffects(op.allocationId);
        const resources: readonly OwnedResource[] = await journaledResources(plan);
        if (unknown && missingReplacementReceipt(resources))
        {
            return;
        }
        await this.options.execution.revokeStop({ ...plan, cleanupResources: resources });
        return;
      }
      await this.options.execution.revokeStop(plan);
    };
    const recovery: CleanupRecoveryResult = await recoverCleanup(
      {
        ...(retention === undefined ? {} : { retention }),
        ...(storageFence === undefined ? {} : { saveOperationId: storageFence.operationId }),
        ...(saveCheckoutId === undefined ? {} : { saveCheckoutId }),
        ...(returnHandoff === undefined ? {} : { returnHandoff }),
        computeExited: op.result.returnComputeExit != null,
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
        journaledResources,
        cleanupPlan: async (resources: readonly OwnedResource[]) => ({
          ...(await loadBaseCleanupPlan()),
          cleanupResources: resources,
        }),
        inspect: this.inspect.bind(this),
        revokeStop,
        recordObserved: async (resources: readonly OwnedResource[]) => this.recordObjects(op, resources),
        hasUnknownCreateEffects: () =>
          this.dependencies.store.unknownCreateEffects(op.allocationId),
        ...(storageFence && storageReturn && liveClaim
          ? { reconcileStorageReturn: async (plan: ProvisionPlan, inspection: Inspection, retention: ReturnRetention): Promise<StorageReturnProgress> =>
            {
              await confirmReturnOwner();
              return storageReturn.reconcile({
                fence: storageFence, plan, inspection, retention,
                ...(saveCheckoutId === undefined ? {} : { checkoutId: saveCheckoutId }),
              });
            } }
          : {}),
        ...(subject.kind === "tenant" ? {
          recordReturnProgress: (progress: Pick<CleanupReturnProgress, "receipt" | "computeExit">): Promise<void> =>
            this.dependencies.store.recordCleanupReturnProgress({
              ...progress,
              operationId: op.id,
              allocationId: op.allocationId,
              generation: op.generation,
              controlVersion: op.controlVersion,
              ticketId: subject.ticketId,
              token,
              operationVersion: op.version,
              now: this.now(),
            }),
        } : {}),
        destroy: async (plan: ProvisionPlan, resource: OwnedResource): Promise<CleanupReceipt | void> =>
        {
          // Cleanup ranks the workload and volumes before its address owner.
          if (resource.kind === "network_policy" || resource.kind === "vm")
          {
            await withdrawRoute();
          }
          await confirmReturnOwner();
          return this.options.execution.destroy(plan, resource);
        },
        ...(this.options.execution.reconcileMissingParent
          ? { reconcileMissingParent: async (plan: ProvisionPlan) =>
            {
              await confirmReturnOwner();
              return this.options.execution.reconcileMissingParent?.(plan);
            } }
          : {}),
        defer: async (reason: string | undefined) =>
        {
          // Initial creation still requires immediate containment. Reload
          // receipts even when the previous unknown check raced a late write.
          if (!retention && endpoint && reason === "create_effect_outcome_unknown")
          {
            const plan: ProvisionPlan = await loadBaseCleanupPlan();
            const resources: readonly OwnedResource[] = await journaledResources(plan);
            if (!missingReplacementReceipt(resources))
            {
                await this.options.execution.revokeStop({ ...plan, cleanupResources: resources });
            }
          }
          await this.defer(op, token, reason);
        },
      },
    );
    if (recovery.state === "deferred")
    {
      return;
    }
    // A never-created or already absent network needs no destroy call.
    await withdrawRoute();
    liveClaim?.signal.throwIfAborted();
    // Released endpoint members remain durable for the network reconciler.
    // The local return must not wait for a disconnected management API.
    const completed: boolean = await completeReturn(
      {
        readEnvironmentLifecycle:
          this.dependencies.store.readEnvironmentLifecycle.bind(
            this.dependencies.store,
          ),
        unknownCreateEffects: this.dependencies.store.unknownCreateEffects.bind(
          this.dependencies.store,
        ),
        finishCleanup: async (input: CleanupCompletion): Promise<void> =>
        {
          const retiredAccessSecretRef: string | undefined =
            baseCleanupPlan && recovery.evidence.containment === undefined
              ? await this.options.execution.retireAccessMaterial?.(baseCleanupPlan)
              : undefined;
          await this.dependencies.lifecycle.finishEnvironmentCleanup({
            ...input,
            ...(retiredAccessSecretRef === undefined ? {} : { retiredAccessSecretRef }),
          });
        },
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
    {
      await this.defer(op, token, "create_effect_outcome_unknown");
    }
  }
  /**
   * Records the attempt decision and preserves the first classified provider failure.
   * @param op - Claimed operation.
   * @param token - Current owner token.
   * @param diagnostic - Stable reason to defer.
   * @param failure - Optional classified provider failure.
   * @param readinessDeadline - Deadline already assigned to a pending readiness observation.
   * @param dockerRecovery - Decision for the original Docker allocation.
   */
  private async defer(
    op: ClaimedOperation,
    token: string,
    diagnostic: string = "operation_not_ready",
    failure?: ExecutionFailure,
    readinessDeadline?: number | null,
    dockerRecovery?: AllocationAttemptFailure["dockerRecovery"],
  ): Promise<void>
  {
    const now: number = this.now();
    const attempt: number = op.attemptCount;
    const previousRestarts: unknown = op.result.dockerRestartAttempts;
    const restartAttempts: number = typeof previousRestarts === "number" ? previousRestarts + 1 : 1;
    const mode: string | undefined = executionMode(op.intent);
    const provisionDeadline: number | undefined =
      (mode === "hyperv" || mode === "tart") && op.kind === "allocation.provision" &&
      creationJournalRequired(op.result) && op.desiredState === "present" &&
      op.controlVersion === op.allocationControlVersion && op.deadlineMs !== null && op.deadlineMs > now
        ? op.deadlineMs
        : undefined;
    const decision: ReturnType<typeof OperationRecovery.defer> = OperationRecovery.defer(
      dockerRecovery === "restart" ? restartAttempts : attempt,
      now,
      diagnostic,
      readinessDeadline,
      provisionDeadline,
    );
    const retryAtMs: number | null = dockerRecovery === "restart" && (op.deadlineMs === null || decision.nextCheckAtMs < op.deadlineMs)
      ? decision.nextCheckAtMs
      : null;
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
      decision: dockerRecovery === "restart"
        ? { ...decision, nextCheckAtMs: retryAtMs ?? op.deadlineMs ?? decision.nextCheckAtMs }
        : decision,
      ...(dockerRecovery && failure?.provider === "docker" && {
        dockerRecovery: {
          detail: failure,
          restartAttempts,
          retryAtMs,
          ...(dockerRecovery === "return" && { cleanupId: randomUUID() }),
        },
      }),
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
