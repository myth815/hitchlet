import type { CursorPage, ResourceEvent } from "@hitchlet/contracts";
import type { ResourceEventFacts, ResourceEventQuery, ResourceEventSource } from "@hitchlet/contracts/resource-events";
import { describe, expect, it } from "vitest";
import {
    decideCommandReplay,
    managementCommandReceipt,
    managementReviewDetails,
    ResourceEventHistory,
    type ManagementCommandRecord,
} from "../src/index.js";

describe("management audit policy", () =>
{
    it("executes once and then replays only a completed matching command", () =>
    {
        expect(
            decideCommandReplay("hash", {
                requestHash: "hash",
                responseAvailable: false,
            }, true),
        ).toEqual({ kind: "execute" });
        expect(
            decideCommandReplay("hash", {
                requestHash: "hash",
                responseAvailable: true,
            }, false),
        ).toEqual({ kind: "replay" });
        expect(
            decideCommandReplay("hash", {
                requestHash: "other",
                responseAvailable: true,
            }, false),
        ).toEqual({ kind: "conflict" });
        expect(
            decideCommandReplay("hash", {
                requestHash: "hash",
                responseAvailable: false,
            }, false),
        ).toEqual({ kind: "unknown" });
    });

    it("keeps an unknown outcome explicit in its receipt and investigation", () =>
    {
        const record: ManagementCommandRecord = {
            key: "key",
            path: "profile",
            responseAvailable: false,
            responseStatus: null,
            createdAtMs: 10,
            reviewedAtMs: null,
        };
        expect(managementCommandReceipt(record)).toMatchObject({
            state: "unknown",
            status: null,
            reviewedAtMs: null,
        });
        expect(managementReviewDetails({ key: "key" }).conclusion).toContain(
            "original outcome remains unchanged",
        );
    });
});

it("preserves the valid page and live prefix before a malformed persisted event", async function testResourceEventBoundary(): Promise<void>
{
    const event: ResourceEventFacts = {
        id: "1",
        aggregateType: "ticket",
        aggregateId: "19e65854-ab04-4ab0-9a7e-2c9f97bd57eb",
        aggregateVersion: 1,
        eventType: "ticket.ready",
        occurredAtMs: 1_000,
        payload: {},
    };
    const source: ResourceEventSource = { select };
    const history: ResourceEventHistory = new ResourceEventHistory(source);
    const query: ResourceEventQuery = { ticketId: event.aggregateId, limit: 1 };
    const page: CursorPage<ResourceEvent> = await history.page("owner", query);
    expect(page.items).toMatchObject([{ id: "1", eventType: "ticket.ready" }]);
    expect(page.nextCursor).toBe("1");

    const events: Iterable<ResourceEvent> = await history.readAfter("owner", { ...query, limit: 2 });
    const iterator: Iterator<ResourceEvent> = events[Symbol.iterator]();
    expect(iterator.next()).toMatchObject({ done: false, value: { id: "1" } });
    expect(iterator.next.bind(iterator)).toThrow();

    /**
     * Returns one good event followed by a persisted event with a bad identifier.
     * @param consumerId - Requested owner.
     * @param after - Starting cursor.
     * @param ticketId - Ticket whose events are requested.
     * @param limit - Maximum retrieval count.
     * @returns The two events in source order.
     */
    async function select(consumerId: string, after: string, ticketId: string | null, limit: number): Promise<readonly ResourceEventFacts[]>
    {
        expect([consumerId, after, ticketId, limit]).toEqual(["owner", "0", event.aggregateId, 2]);
        return [event, { ...event, id: "2", aggregateId: "invalid" }];
    }
});
