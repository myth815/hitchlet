import type { ImageValidationCleanupTransition } from "@hitchlet/contracts/internal";
import type {
  EnvironmentReadyTransaction,
  InitialLeaseWindow,
  ProvisioningLeaseTerms,
} from "@hitchlet/contracts/lease-environment";
import type {
  TicketLifecycleAction,
  TicketLifecycleSnapshot,
  TicketPhaseTransition,
} from "@hitchlet/contracts/ticket-lifecycle";
import type { TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import type {
  CleanupCompletion,
  Handoff,
} from "@hitchlet/environment-lifecycle";
import type { OwnedResource, ReadyReceipt } from "@hitchlet/execution-contract";
import type { OperationWorker } from "@hitchlet/execution-engine";
import { LeaseTiming } from "@hitchlet/leases";
import { TicketLifecycle } from "@hitchlet/tickets";
import {
  TicketLifecycleEvent,
  type TicketLifecycleEvents,
} from "@hitchlet/tickets";

/** Atomic writes joining a native lifecycle with Ticket, Lease and Capacity. */
interface OperationLifecycleTransactions
  extends EnvironmentReadyTransaction<ReadyReceipt, OwnedResource> {
  readTicketLifecycle(
    ticketId: string,
  ): Promise<TicketLifecycleSnapshot | undefined>;
  ticketHandoffContext(
    ticketId: string,
  ): Promise<
    | { ticket: TicketLifecycleSnapshot; terms: ProvisioningLeaseTerms }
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
  finishCleanup(
    input: CleanupCompletion,
    ticket: TicketPhaseTransition<
      TicketLifecycleAction.ConfirmReturn,
      "releasing",
      "released"
    > | null,
    validation?: ImageValidationCleanupTransition,
  ): Promise<void>;
}

/** Composes domain decisions into the shared lifecycle transactions. */
export class OperationLifecycleCoordinator {
  private readonly leaseTiming: LeaseTiming = new LeaseTiming();

  /**
   * Connects native evidence to the associated Ticket and Image effects.
   * @param transactions - Lifecycle facts and atomic writes.
   * @param prepareVerifiedCleanup - Image qualification's verified cleanup transition.
   * @param now - Shared controller clock.
   * @param events - Optional publisher for committed Ticket lifecycle events.
   */
  constructor(
    private readonly transactions: OperationLifecycleTransactions,
    private readonly prepareVerifiedCleanup: (
      validationId: string,
    ) => Promise<ImageValidationCleanupTransition>,
    private readonly now: () => number,
    private readonly events?: TicketLifecycleEvents,
  ) {}
  /**
   * Composes verified delivery with Ticket and Lease writes and publishes after their common commit.
   * @param handoff - Original native proof and the durable execution fence.
   * @returns Whether the authorized handoff was still within its eligible window.
   */
  public async commitTenantHandoff(handoff: Handoff): Promise<boolean> {
    const { provisionDeadline, ...evidence }: Handoff = handoff;
    const context = await this.transactions.ticketHandoffContext(
      handoff.ticketId,
    );
    if (!context) return false;
    const starts: number = this.now();
    const window: InitialLeaseWindow | undefined =
      this.leaseTiming.openInitialWindow(context.terms, starts);
    if (!window || (provisionDeadline !== null && starts >= provisionDeadline))
      return false;

    const ticket = new TicketLifecycle(context.ticket).confirmDelivery();
    await this.transactions.completeReady({ ...evidence, ...window }, ticket);
    this.events?.publish(TicketLifecycleEvent.Provisioned, handoff.ticketId);
    return true;
  }

  /**
   * Records that the environment reserved for this Ticket entered provisioning.
   * @param ticketId - Original Ticket from the claimed operation.
   * @param now - Time of the worker's original attempt.
   */
  public async beginTenantProvisioning(
    ticketId: string,
    now: number,
  ): Promise<void> {
    const snapshot: TicketLifecycleSnapshot | undefined =
      await this.transactions.readTicketLifecycle(ticketId);
    if (snapshot?.phase === "reserved") {
      await this.transactions.markProvisioning(
        new TicketLifecycle(snapshot).beginProvisioning(),
        now,
      );
    }
  }

  /**
   * Commits verified physical absence alongside any Ticket completion it authorizes.
   * @param input - Original return operation and verified absence evidence.
   */
  public async finishEnvironmentCleanup(
    input: CleanupCompletion,
  ): Promise<void> {
    if (input.ticketId === null) {
      if (input.validationId) {
        const verification = await this.prepareVerifiedCleanup(
          input.validationId,
        );
        await this.transactions.finishCleanup(input, null, verification);
      } else {
        await this.transactions.finishCleanup(input, null);
      }
      return;
    }
    const snapshot: TicketLifecycleSnapshot | undefined =
      await this.transactions.readTicketLifecycle(input.ticketId);
    if (snapshot?.phase !== "releasing") {
      throw Object.assign(
        new Error("Ticket no longer permits verified return"),
        { code: "STORAGE_CAS_FAILED" },
      );
    }
    await this.transactions.finishCleanup(
      input,
      new TicketLifecycle(snapshot).confirmReturn(),
    );
  }
}

interface LifecycleReconciliationEffects {
  readonly ticketReturns: TicketReturnOperations;
  expireValidation(now: number): Promise<number>;
  retryBlockedValidations(): Promise<void>;
  scheduleDrainedInfrastructure(now: number): Promise<void>;
}

/** Application-level sequencing of independently owned lifecycle actions. */
export class BackendOperationWorker {
  constructor(
    private readonly engine: OperationWorker,
    private readonly effects: LifecycleReconciliationEffects,
    private readonly now: () => number,
  ) {}

  /** Runs durable operations and integrity audits explicitly for maintenance callers. */
  async reconcile(): Promise<number> {
    await this.effects.scheduleDrainedInfrastructure(this.now());
    return this.engine.reconcile();
  }

  /** Schedules infrastructure reclamation before processing durable operations. */
  async reconcileOperations(): Promise<number> {
    await this.effects.scheduleDrainedInfrastructure(this.now());
    return this.engine.reconcileOperations();
  }

  /** Reads integrity evidence independently of the Ticket scheduling lane. */
  reconcileIntegrityAudits(): Promise<number> {
    return this.engine.reconcileIntegrityAudits();
  }

  /** Runs allocation cleanup while the Controller owns the independent network loop. */
  reconcileAllocationCleanup(): Promise<number> {
    return this.engine.reconcileAllocationCleanup();
  }

  /** Runs both cleanup phases when invoked manually. */
  reconcileCleanupLane(): Promise<number> {
    return this.engine.reconcileCleanupLane();
  }

  /**
   * Runs one specific durable operation.
   * @param operationId - Original operation identity.
   * @returns Whether the engine claimed the operation.
   */
  run(operationId: string): Promise<boolean> {
    return this.engine.run(operationId);
  }

  /**
   * Requests another attempt of an existing failed operation.
   * @param operationId - Original operation identity.
   * @param reason - Operator's explanation.
   */
  retryFailedOperation(operationId: string, reason: string): Promise<void> {
    return this.engine.retryFailedOperation(operationId, reason);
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
      await this.effects.expireValidation(this.now());
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      expired = await this.effects.ticketReturns.reconcile();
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
    await this.retryBlockedValidations(onValidationFailure);
    return this.reconcileOperations();
  }

  /** Retries image admission on the scheduling lane before placing queued Tickets. */
  async retryBlockedValidations(
    onValidationFailure?: (error: unknown) => void,
  ): Promise<void> {
    try {
      await this.effects.retryBlockedValidations();
    } catch (error: unknown) {
      if (!onValidationFailure) throw error;
      onValidationFailure(error);
    }
  }
  expireDue(): Promise<number> {
    return this.effects.ticketReturns.expireDue();
  }
}
