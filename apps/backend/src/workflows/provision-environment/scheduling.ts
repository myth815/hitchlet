import type { BackendOperationWorker } from "./operation-coordination.js";
import type { ConsumerTicketLifecycle } from "@hitchlet/leases";
import type { LeaseService } from "@hitchlet/leases";
import type { TicketPlacement } from "@hitchlet/contracts/ticket-admission";
import type { AdminService } from "../manage-platform/inventory-admin.js";

/**
 * Reconciles existing operations, reserves waiting Tickets and executes their new operations.
 * @param worker - Existing operation reconciliation and the independent image retry pass.
 * @param tickets - Ticket placement through its public application port.
 * @param onValidationFailure - Reports image retry failures without failing Ticket scheduling.
 * @returns Completion of this scheduling pass.
 */
export async function reconcileTicketScheduling(
  worker: Pick<
    BackendOperationWorker,
    "reconcileScheduledWork" | "reconcileOperations"
  >,
  tickets: Pick<TicketPlacement, "reserveNext">,
  onValidationFailure?: (error: unknown) => void,
): Promise<void> {
  await worker.reconcileScheduledWork(onValidationFailure);
  await reserveWaitingTickets(tickets);
  await worker.reconcileOperations();
}

/** Drains the eligible queue in its existing consumer-fair order. Each reservation is its own atomic decision. */
export async function reserveWaitingTickets(
  tickets: Pick<TicketPlacement, "reserveNext">,
  stop?: AbortSignal,
  onFirstReservation?: () => void,
): Promise<number> {
  let reserved = 0;
  while (!stop?.aborted && (await tickets.reserveNext())) {
    reserved++;
    if (reserved === 1) onFirstReservation?.();
  }
  return reserved;
}

/**
 * Runs the durable lease passes in order, independently of external operation I/O.
 * @param leases - Reconciles pending renewal decisions.
 * @param worker - Reconciles Ticket expiry.
 * @param automatic - Reconciles automatic lease acceptance and renewal when configured.
 * @returns Resolves after all configured passes finish successfully.
 * @throws The original failure or an aggregate of failures, reported after all passes.
 */
export async function reconcileLeaseAndExpiryIntents(
  leases: Pick<LeaseService, "reconcilePending">,
  worker: Pick<BackendOperationWorker, "reconcileExpiries">,
  automatic?: Pick<ConsumerTicketLifecycle, "reconcile">,
): Promise<void> {
  await runOrderedPasses(
    [
      () => automatic?.reconcile(),
      () => leases.reconcilePending(),
      () => worker.reconcileExpiries(),
    ],
    "Lease and expiry reconciliation failed",
  );
}

/**
 * Refreshes configured providers and runtime disk facts in the existing order.
 * @param admin - Inventory refresh entry points.
 * @param observeDisks - Docker runtime disk observation pass.
 * @param includeNative - Whether to refresh Tart and Hyper-V as well.
 * @returns Completion after every configured observation pass.
 * @throws The original failure or an aggregate if multiple passes fail.
 */
export async function refreshProviderObservations(
  admin: Pick<
    AdminService,
    | "refreshDockerObservations"
    | "refreshTartObservations"
    | "refreshHyperVObservations"
  >,
  observeDisks: () => Promise<unknown>,
  includeNative: boolean,
): Promise<void> {
  const passes: (() => Promise<unknown>)[] = [
    () => admin.refreshDockerObservations(),
  ];
  if (includeNative) {
    passes.push(
      () => admin.refreshTartObservations(),
      () => admin.refreshHyperVObservations(),
    );
  }
  passes.push(observeDisks);
  await runOrderedPasses(passes, "Provider observation refresh failed");
}

/**
 * Runs independent work in order and reports failures once all passes complete.
 * @param passes - Configured actions in their execution order.
 * @param failureMessage - Description used when multiple passes fail.
 * @returns Completion after all passes settle.
 * @throws The original failure or an aggregate of failures in execution order.
 */
async function runOrderedPasses(
  passes: readonly (() => Promise<unknown> | undefined)[],
  failureMessage: string,
): Promise<void> {
  const failures: unknown[] = [];
  for (const pass of passes) {
    try {
      await pass();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, failureMessage);
  }
}
