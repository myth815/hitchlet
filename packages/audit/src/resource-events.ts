import { ResourceEventSchema, type CursorPage, type ResourceEvent } from "@hitchlet/contracts";
import type { ResourceEventFacts, ResourceEventHistoryPort, ResourceEventQuery, ResourceEventSource } from "@hitchlet/contracts/resource-events";

/** Exposes the same scoped event history to paged readers and live subscribers. */
export class ResourceEventHistory implements ResourceEventHistoryPort
{
    /**
     * Uses the authoritative, owner-scoped event source.
     * @param source - Persisted cursor-ordered resource events.
     */
    public constructor(private readonly source: ResourceEventSource)
    {
    }

    /**
     * Reads one owner-visible page and computes the continuation cursor.
     * @param consumerId - Authenticated owner.
     * @param query - Cursor, optional Ticket, and page size.
     * @returns Events in cursor order and the next cursor, if present.
     */
    public async page(consumerId: string, query: ResourceEventQuery): Promise<CursorPage<ResourceEvent>>
    {
        const limit: number = query.limit ?? 50;
        const rows: readonly ResourceEventFacts[] = await this.source.select(consumerId, query.after ?? "0", query.ticketId ?? null, limit + 1);
        const items: readonly ResourceEvent[] = rows.slice(0, limit).map(projectEvent);
        return { items, nextCursor: rows.length > limit ? items.at(-1)?.id ?? null : null };
    }

    /**
     * Reads the next events for one live subscription.
     * @param consumerId - Authenticated owner.
     * @param query - Cursor, optional Ticket, and batch size.
     * @returns Events in cursor order.
     */
    public async readAfter(consumerId: string, query: ResourceEventQuery): Promise<Iterable<ResourceEvent>>
    {
        const rows: readonly ResourceEventFacts[] = await this.source.select(
            consumerId, query.after ?? "0", query.ticketId ?? null, query.limit ?? 50,
        );
        return projectEvents(rows);
    }
}

/**
 * Projects each stream event when the caller is ready to deliver it.
 * @param records - Events in storage order.
 * @yields The next validated event.
 */
function* projectEvents(records: readonly ResourceEventFacts[]): IterableIterator<ResourceEvent>
{
    for (const record of records)
    {
        yield projectEvent(record);
    }
}

/**
 * Validates a persisted event at the delivery boundary.
 * @param record - Decoded event facts from the store.
 * @returns The public resource event.
 */
function projectEvent(record: ResourceEventFacts): ResourceEvent
{
    return ResourceEventSchema.parse({
        id: record.id,
        aggregateType: record.aggregateType,
        aggregateId: record.aggregateId,
        aggregateVersion: record.aggregateVersion,
        eventType: record.eventType,
        occurredAt: new Date(record.occurredAtMs).toISOString(),
        payload: record.payload,
    });
}
