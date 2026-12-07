import type { TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import {
  SQLiteHitchletTicketLedger,
  SQLiteTicketReturnEvidenceSource,
} from "@hitchlet/sqlite/tickets";
import {
  FoundationTicketReturnReconciler,
  TicketReturns,
} from "@hitchlet/tickets";
import type { Storage } from "../../persistence/index.js";
import {
  TicketDeadlines,
  type TicketLifecycleEvents,
} from "../../tickets/index.js";

/**
 * Composes the Ticket return workflow with its durable evidence and ledger.
 * @param storage - Controller ledger shared by the two services.
 * @param now - Controller clock.
 * @param id - Cleanup operation identifier source.
 * @param events - Optional wake-up for durable termination.
 * @returns The assembled return workflow.
 */
export function createTicketReturns(
  storage: Storage,
  now: () => number,
  id: () => string,
  events: TicketLifecycleEvents | undefined,
): TicketReturnOperations {
  const deadlines: TicketDeadlines = new TicketDeadlines(
    storage,
    now,
    id,
    events,
  );
  const returnEvidence: SQLiteTicketReturnEvidenceSource =
    new SQLiteTicketReturnEvidenceSource(storage);
  const reconciliation: FoundationTicketReturnReconciler =
    new FoundationTicketReturnReconciler(
      new SQLiteHitchletTicketLedger(storage, now),
      returnEvidence,
      returnEvidence,
      now,
      id,
    );
  return new TicketReturns(
    {
      terminateAllocated: deadlines.terminateAllocated.bind(deadlines),
      expireDue: deadlines.expireDue.bind(deadlines),
      reconcileTerminations:
        reconciliation.reconcileTerminations.bind(reconciliation),
    },
    now,
    id,
  );
}
