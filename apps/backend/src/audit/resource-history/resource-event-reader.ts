import type { Storage } from "../../persistence/index.js";
import type { ReadRow } from "../../persistence/read-projection.js";

/** Reads durable resource events in cursor order within a consumer's scope. */
export class ResourceEventReader {
  constructor(private readonly storage: Storage) {}

  /**
   * Reads events with an optional restriction to a single ticket.
   * @param consumerId - The authenticated owner.
   * @param after - The last event already read.
   * @param ticketId - The optional ticket filter.
   * @param limit - Maximum rows to return.
   * @returns The matching event rows.
   */
  events(
    consumerId: string,
    after: bigint,
    ticketId: string | null,
    limit: number,
  ) {
    return this.storage.all<ReadRow>(
      `SELECT e.* FROM events e WHERE
      (e.consumer_id=? OR (e.consumer_id IS NULL AND e.aggregate_type='ticket' AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=e.aggregate_id AND t.consumer_id=?)))
      AND e.id>? AND (? IS NULL OR (e.aggregate_type='ticket' AND e.aggregate_id=?)) ORDER BY e.id LIMIT ?`,
      [consumerId, consumerId, after, ticketId, ticketId, limit],
    );
  }
}
