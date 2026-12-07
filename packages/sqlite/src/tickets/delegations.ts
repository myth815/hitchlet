import {
  TicketDelegationEntrySchema,
  type TicketDelegationDirectory,
  type TicketDelegationEntry,
} from "@hitchlet/contracts";
import type { Storage } from "../index.js";

/** SQL projection of immutable delegation edges and operational child phases. */
export class SQLiteTicketDelegationDirectory
  implements TicketDelegationDirectory
{
  /** @param storage - The controller's existing Ticket database connection. */
  constructor(private readonly storage: Pick<Storage, "get" | "all">) {}

  /**
   * Verifies that the authenticated actor owns the original parent Ticket.
   * @param parentTicketId - Original parent Ticket.
   * @param issuerId - Requesting consumer.
   * @returns Whether the requesting consumer owns the parent.
   */
  async ownsParent(parentTicketId: string, issuerId: string): Promise<boolean> {
    return Boolean(
      await this.storage.get(
        "SELECT 1 FROM tickets WHERE id=? AND consumer_id=?",
        [parentTicketId, issuerId],
      ),
    );
  }

  /**
   * Reads whether the named recipient currently has a consumer role eligible for admission.
   * @param recipientId - Intended holder of the new child Ticket.
   * @returns Whether a grant can be submitted for this consumer.
   */
  async isRecipientEligible(recipientId: string): Promise<boolean> {
    return Boolean(
      await this.storage.get(
        "SELECT 1 FROM consumers WHERE id=? AND status='active' AND role<>'viewer'",
        [recipientId],
      ),
    );
  }

  /**
   * Reads the original committed grant before evaluating another request with the same key.
   * @param parentTicketId - Original parent Ticket.
   * @param issuerId - Consumer that issued the grant.
   * @param requestKey - Original grant key.
   * @returns The committed child and its request fingerprint when found.
   */
  grantReceipt(
    parentTicketId: string,
    issuerId: string,
    requestKey: string,
  ): Promise<
    | {
        readonly ticketId: string;
        readonly requestHash: string;
      }
    | undefined
  > {
    return this.storage.get(
      "SELECT ticket_id AS ticketId,request_hash AS requestHash FROM hitchlet_ticket_relations WHERE parent_ticket_id=? AND issuer_consumer_id=? AND request_key=?",
      [parentTicketId, issuerId, requestKey],
    );
  }

  /**
   * Reads direct, issuer-scoped relationships with no environment credentials.
   * @param parentTicketId - Original parent Ticket.
   * @param issuerId - Consumer that issued the grant.
   * @param ticketId - Specific child to look up when requested.
   * @returns Published phases for the matching children.
   */
  async issuedChildren(
    parentTicketId: string,
    issuerId: string,
    ticketId?: string,
  ): Promise<readonly TicketDelegationEntry[]> {
    const rows = await this.storage.all<{
      ticketId: string;
      recipientId: string;
      phase: string;
      authorityUntilMs: bigint | number;
    }>(
      `SELECT d.ticket_id AS ticketId,t.consumer_id AS recipientId,t.phase,d.authority_until_ms AS authorityUntilMs
         FROM hitchlet_ticket_relations d JOIN tickets t ON t.id=d.ticket_id
        WHERE d.parent_ticket_id=? AND d.issuer_consumer_id=? AND (? IS NULL OR d.ticket_id=?)
        ORDER BY t.created_at_ms,d.ticket_id`,
      [parentTicketId, issuerId, ticketId ?? null, ticketId ?? null],
    );
    return rows.map(
      (row): TicketDelegationEntry =>
        TicketDelegationEntrySchema.parse({
          ...row,
          authorityUntilMs: Number(row.authorityUntilMs),
        }),
    );
  }
}
