import { TicketReturns } from "@hitchlet/environment-lifecycle";
import type { Storage } from "../../persistence/index.js";
import {
  FoundationLeaseContracts,
  TicketDeadlines,
  type TicketLifecycleEvents,
} from "../../tickets/index.js";

/**
 * Connects environment return to the backend's durable Ticket and Foundation services.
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
): TicketReturns {
  const deadlines: TicketDeadlines = new TicketDeadlines(
    storage,
    now,
    id,
    events,
  );
  const contracts: FoundationLeaseContracts = new FoundationLeaseContracts(
    storage,
    now,
  );
  return new TicketReturns(
    {
      terminateAllocated: deadlines.terminateAllocated.bind(deadlines),
      expireDue: deadlines.expireDue.bind(deadlines),
      reconcileTerminations: contracts.reconcileTerminations.bind(contracts),
    },
    now,
    id,
  );
}
