import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteHitchletTicketLedger,
  SQLiteTicketDeadlineStore,
  SQLiteTicketReturnEvidenceSource,
} from "@hitchlet/sqlite/tickets";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import type { TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import { createTicketReturns as composeReturns } from "../../workflows/return-environment/reconcile-ticket-returns.js";
import { isDeadlineConflict } from "./ticket-deadlines.js";

/**
 * Selects the original durable evidence and settlement ports for one Controller.
 * @param storage - Ledger shared with provisioning and reservation.
 * @param now - Controller clock.
 * @param id - Original cleanup identity source.
 * @param events - Optional post-commit wakeup notifications.
 * @returns Return and expiry operations on this ledger.
 */
export function createTicketReturns(
  storage: Storage,
  now: () => number,
  id: () => string,
  events: TicketLifecycleEvents | undefined,
): TicketReturnOperations {
  const evidence = new SQLiteTicketReturnEvidenceSource(storage);
  return composeReturns({
    now,
    id,
    events,
    deadlineStore: new SQLiteTicketDeadlineStore(storage),
    isDeadlineConflict,
    ledger: new SQLiteHitchletTicketLedger(storage, now),
    evidence,
    branches: evidence,
  });
}
