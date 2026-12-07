import type { OperationWorker } from "../operations/operation-worker.js";
import type { LeaseService, TicketService } from "../../tickets/index.js";
import { reconcileTicketScheduling } from "../../entrypoints/background/controller-lanes.js";

/** Keeps startup replay on the main lane and delays new reservations until it settles. */
export function createTartRecoveryTick(input: {
  worker: Pick<
    OperationWorker,
    "reconcileBeforeScheduling" | "reconcileScheduledWork" | "reconcile"
  >;
  tickets: Pick<TicketService, "reserveNext">;
  leases: Pick<LeaseService, "reconcilePending">;
  onValidationFailure?: (error: unknown) => void;
}) {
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
