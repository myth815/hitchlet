import type { Storage } from "../../persistence/index.js";
import { SQLiteRenewalStore } from "@hitchlet/sqlite/tickets";
import { ConsumerTicketLifecycle, type LeaseService } from "@hitchlet/ticket-lifecycle/renewals";

/**
 * Checks an owner's frozen authority for server-managed acceptance.
 * @param storage - Active controller database.
 * @param consumerId - Authenticated Ticket owner.
 * @param ticketId - Original durable Ticket identifier.
 * @returns Whether the request opted into automatic acceptance.
 */
export function isAutomaticConsumerTicket(
  storage: Storage,
  consumerId: string,
  ticketId: string,
): Promise<boolean> {
  return new SQLiteRenewalStore(storage).isAutomaticTicket(
    consumerId,
    ticketId,
  );
}

/**
 * Connects automatic lease handling to durable candidates.
 * @param storage - Active controller database.
 * @param leases - Configured renewal use case.
 * @param now - Clock shared by the lease lane.
 * @returns The automatic lease reconciler.
 */
export function createConsumerTicketLifecycle(
  storage: Storage,
  leases: LeaseService,
  now: () => number = Date.now,
): ConsumerTicketLifecycle {
  return new ConsumerTicketLifecycle(new SQLiteRenewalStore(storage), leases, now);
}

export type { ConsumerTicketLifecycle } from "@hitchlet/ticket-lifecycle/renewals";
