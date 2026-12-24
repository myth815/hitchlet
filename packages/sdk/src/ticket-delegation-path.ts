import type { Id } from "@hitchlet/contracts/public";

/**
 * Address the delegations collection under a specific parent Ticket.
 * @param parentTicketId - Validated parent Ticket ID.
 * @returns The collection's relative API path.
 */
export function ticketDelegationPath(parentTicketId: Id): string {
  return `/v1/tickets/${encodeURIComponent(parentTicketId)}/delegations`;
}
