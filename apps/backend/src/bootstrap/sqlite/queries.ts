import { TicketQueries } from "@hitchlet/tickets";
import { isNodeObservationFresh } from "@hitchlet/capacity";
import { LeaseTiming } from "@hitchlet/leases";
import { SQLiteTicketViewReader } from "@hitchlet/sqlite/tickets";
import type { Storage } from "@hitchlet/sqlite";

export type { TicketQueries } from "@hitchlet/tickets";

/**
 * Connects Ticket queries to the projection store and the Lease usage policy.
 * @param storage - Shared Controller storage.
 * @param now - Clock for evaluating observed Ticket and Lease state.
 * @returns The assembled Ticket queries.
 */
export function createTicketQueries(
  storage: Storage,
  now: () => number = Date.now,
): TicketQueries {
  return new TicketQueries(
    new SQLiteTicketViewReader(storage),
    new LeaseTiming(),
    isNodeObservationFresh,
    now,
  );
}
