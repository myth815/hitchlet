import type {
  Id,
  TicketDelegationClient,
  TicketDelegationEntry,
  TicketDelegationReceipt,
  TicketDelegationRequest,
} from "@hitchlet/contracts/public";
import {
  ticketDelegationGrant,
  type TicketDelegationGrantActions,
} from "./ticket-delegation-grant.js";
import type { TicketDelegationGrantOptions } from "./ticket-delegation-prepared.js";
import {
  ticketDelegationRelationships,
  type TicketDelegationRelationshipsActions,
} from "./ticket-delegation-relationships.js";
import type { HttpTransport } from "./transport.js";

/** Actions a Ticket holder can take on the grants they issue. */
export class TicketDelegations implements TicketDelegationClient {
  private readonly grants: TicketDelegationGrantActions;
  private readonly relationships: TicketDelegationRelationshipsActions;

  /**
   * Bind the issuer operations to the client's authenticated transport.
   * @param http - Hitchlet transport used by the consumer.
   */
  public constructor(http: HttpTransport) {
    this.grants = ticketDelegationGrant(http);
    this.relationships = ticketDelegationRelationships(http);
  }

  /**
   * Grant an environment to a named consumer under the given parent.
   * @param parentTicketId - Parent Ticket held by the authenticated issuer.
   * @param request - Recipient and the child's resource application.
   * @param options - Optional durable request key and persistence callback.
   * @returns Receipt identifying the child created or replayed.
   * @remarks After an unknown result, retry with the original parent, request, and key.
   */
  public async grant(
    parentTicketId: Id,
    request: TicketDelegationRequest,
    options: TicketDelegationGrantOptions = {},
  ): Promise<TicketDelegationReceipt> {
    return this.grants.grant(parentTicketId, request, options);
  }

  /**
   * Read the child relationships issued by the authenticated holder.
   * @param parentTicketId - Parent Ticket held by the authenticated issuer.
   * @returns Direct children and their current phases.
   */
  public async list(
    parentTicketId: Id,
  ): Promise<readonly TicketDelegationEntry[]> {
    return this.relationships.list(parentTicketId);
  }

  /**
   * Recall a directly issued child and start return of its descendant environments.
   * @param parentTicketId - Parent Ticket held by the authenticated issuer.
   * @param ticketId - Direct child Ticket to recall.
   * @returns The child's recorded relationship and current phase.
   */
  public async recall(
    parentTicketId: Id,
    ticketId: Id,
  ): Promise<TicketDelegationEntry> {
    return this.relationships.recall(parentTicketId, ticketId);
  }
}
