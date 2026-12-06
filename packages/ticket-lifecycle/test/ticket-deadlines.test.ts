import { describe, expect, it, vi } from "vitest";
import {
    TicketDeadlineService,
    type TicketDeadline,
    type TicketDeadlineStore,
    type TicketDeadlineConflict,
} from "@hitchlet/ticket-lifecycle";

describe("TicketDeadlineService", () =>
{
    it("releases queued Tickets and opens cleanup for allocated Tickets", async () =>
    {
        const store: TicketDeadlineStore = {
            expiredTickets: vi.fn(async (): Promise<readonly TicketDeadline[]> => [
                { id: "queued", phase: "queued", version: 2, claimedAtMs: null },
                { id: "ready", phase: "ready", version: 4, claimedAtMs: 100 },
            ]),
            releaseExpiredQueued: vi.fn(async () => undefined),
            terminateExpired: vi.fn(async () => undefined),
        };
        const publish: ReturnType<typeof vi.fn> = vi.fn();
        const lifecycle: TicketDeadlineService = new TicketDeadlineService(
            store,
            () => 1_000,
            () => "cleanup-id",
            { publish },
            (): boolean => false,
        );

        await expect(lifecycle.expireDue()).resolves.toBe(2);
        expect(store.releaseExpiredQueued).toHaveBeenCalledWith(
            "queued",
            2,
            1_000,
            "queue_timeout",
        );
        expect(store.terminateExpired).toHaveBeenCalledWith({
            id: "ready",
            phase: "ready",
            version: 4,
            reason: "lease_expired",
            cleanupId: "cleanup-id",
            requestHash: expect.any(String),
            now: 1_000,
        });
        expect(publish).toHaveBeenCalledWith("ticket.terminated", "ready");
    });

    it("swallows only compare-and-set races and propagates other store failures", async () =>
    {
        const store: TicketDeadlineStore = {
            expiredTickets: vi.fn(async (): Promise<readonly TicketDeadline[]> => [
                { id: "ready", phase: "ready", version: 1, claimedAtMs: null },
            ]),
            releaseExpiredQueued: vi.fn(async () => undefined),
            terminateExpired: vi.fn(async () =>
            {
                throw new Error("revision conflict");
            }),
        };
        const conflictClassifier: TicketDeadlineConflict = (error: unknown): boolean =>
            error instanceof Error && error.message === "revision conflict";
        const lifecycle: TicketDeadlineService = new TicketDeadlineService(
            store,
            () => 10,
            () => "cleanup-id",
            undefined,
            conflictClassifier,
        );
        await expect(lifecycle.expireDue()).resolves.toBe(0);

        const failing: TicketDeadlineService = new TicketDeadlineService(
            store,
            () => 10,
            () => "cleanup-id",
            undefined,
            (): boolean => false,
        );
        await expect(failing.expireDue()).rejects.toThrow("revision conflict");
    });
});
