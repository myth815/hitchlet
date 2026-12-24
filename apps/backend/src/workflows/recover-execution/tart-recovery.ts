import type { TicketPlacement } from "@hitchlet/contracts/ticket-admission";
import type { BackendOperationWorker } from "../provision-environment/operation-coordination.js";
import { reconcileTicketScheduling } from "../provision-environment/scheduling.js";

/** Pending lease decisions reconciled once during startup recovery. */
interface LeaseReconciliationPort {
  reconcilePending(): Promise<unknown>;
}

/** Keeps startup replay on the main lane and delays new reservations until it settles. */
export function createTartRecoveryTick(input: {
  worker: Pick<
    BackendOperationWorker,
    | "reconcileBeforeScheduling"
    | "reconcileScheduledWork"
    | "reconcileOperations"
  >;
  tickets: Pick<TicketPlacement, "reserveNext">;
  leases: LeaseReconciliationPort;
  onValidationFailure?: (error: unknown) => void;
}): () => Promise<void> {
  let initialRecoveryComplete = false;
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      if (!initialRecoveryComplete) {
        await input.worker.reconcileBeforeScheduling(input.onValidationFailure);
        await input.leases.reconcilePending();
        initialRecoveryComplete = true;
      }
      await reconcileTicketScheduling(
        input.worker,
        input.tickets,
        input.onValidationFailure,
      );
    } finally {
      running = false;
    }
  };
}
