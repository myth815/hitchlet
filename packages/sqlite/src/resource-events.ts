import type {
  ResourceEventFacts,
  ResourceEventSource,
} from "@hitchlet/contracts/resource-events";
import type { Storage } from "./index.js";

type EventRow = {
  readonly id: bigint | number;
  readonly aggregate_type: string;
  readonly aggregate_id: string;
  readonly aggregate_version: bigint | number;
  readonly event_type: string;
  readonly occurred_at_ms: bigint | number;
  readonly payload_json: string;
};

/** Reads and decodes durable events with the original consumer and Ticket filter. */
export class SQLiteResourceEventSource implements ResourceEventSource {
  public constructor(private readonly storage: Pick<Storage, "all">) {}

  /**
   * Reads cursor-ordered resource events owned by the requesting consumer.
   * @param consumerId - Authenticated owner.
   * @param after - Last delivered event ID.
   * @param ticketId - Optional restriction to events for one Ticket.
   * @param limit - Maximum number of events to read.
   * @returns Decoded events with transport-safe identifiers and payloads.
   */
  public async select(
    consumerId: string,
    after: string,
    ticketId: string | null,
    limit: number,
  ): Promise<readonly ResourceEventFacts[]> {
    const rows: EventRow[] = await this.storage.all<EventRow>(
      `SELECT e.* FROM events e WHERE
      (e.consumer_id=? OR (e.consumer_id IS NULL AND e.aggregate_type='ticket' AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=e.aggregate_id AND t.consumer_id=?)))
      AND e.id>? AND (? IS NULL OR (e.aggregate_type='ticket' AND e.aggregate_id=?)) ORDER BY e.id LIMIT ?`,
      [consumerId, consumerId, BigInt(after), ticketId, ticketId, limit],
    );
    return rows.map(projectEvent);
  }
}

/**
 * Decodes the persisted public event shape.
 * @param row - The original SQLite event row.
 * @returns The resource event.
 */
function projectEvent(row: EventRow): ResourceEventFacts {
  return {
    id: String(row.id),
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateVersion: Number(row.aggregate_version),
    eventType: row.event_type,
    occurredAtMs: Number(row.occurred_at_ms),
    payload: eventPayload(row.payload_json),
  };
}

/**
 * Decodes the recorded payload, applying the existing empty event fallback.
 * @param value - Persisted JSON value.
 * @returns The payload supplied to the event schema.
 */
function eventPayload(value: unknown): unknown {
  if (typeof value !== "string") return {};
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}
