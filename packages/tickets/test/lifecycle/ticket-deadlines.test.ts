import { describe, expect, it, vi } from "vitest";
import {
    TicketDeadlineService,
    type TicketDeadline,
    type TicketDeadlineStore,
    type TicketDeadlineConflict,
} from "@hitchlet/tickets";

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
            expectedFirstUse: true,
            verifyDueDeadline: true,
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

    it("continues the expiry pass after a queued Ticket loses its compare-and-set", async () =>
    {
        const queuedRace: Error = new Error("revision conflict");
        const store: TicketDeadlineStore = {
            expiredTickets: vi.fn(async (): Promise<readonly TicketDeadline[]> => [
                { id: "queued", phase: "queued", version: 2, claimedAtMs: null },
                { id: "ready", phase: "ready", version: 4, claimedAtMs: 100 },
            ]),
            releaseExpiredQueued: vi.fn(async () =>
            {
                throw queuedRace;
            }),
            terminateExpired: vi.fn(async () => undefined),
        };
        const conflictClassifier: TicketDeadlineConflict = (error: unknown): boolean =>
            error === queuedRace;
        const lifecycle: TicketDeadlineService = new TicketDeadlineService(
            store,
            () => 1_000,
            () => "cleanup-id",
            undefined,
            conflictClassifier,
        );

        await expect(lifecycle.expireDue()).resolves.toBe(1);
        expect(store.terminateExpired).toHaveBeenCalledWith(expect.objectContaining({
            id: "ready",
            reason: "lease_expired",
        }));

        const failing: TicketDeadlineService = new TicketDeadlineService(
            {
                ...store,
                expiredTickets: vi.fn(async (): Promise<readonly TicketDeadline[]> => [
                    { id: "queued", phase: "queued", version: 2, claimedAtMs: null },
                ]),
                releaseExpiredQueued: vi.fn(async () =>
                {
                    throw new Error("disk full");
                }),
            },
            () => 1_000,
            () => "cleanup-id",
            undefined,
            conflictClassifier,
        );
        await expect(failing.expireDue()).rejects.toThrow("disk full");
    });

    it("journals cleanup for a later expired Ticket before reporting earlier store failures", async () =>
    {
        const queuedFailure: Error = new Error("could not release queued Ticket");
        const allocatedFailure: Error = new Error("could not terminate allocated Ticket");
        const store: TicketDeadlineStore = {
            expiredTickets: vi.fn<TicketDeadlineStore["expiredTickets"]>().mockResolvedValue([
                { id: "queued", phase: "queued", version: 2, claimedAtMs: null },
                { id: "first-allocated", phase: "ready", version: 3, claimedAtMs: 100 },
                { id: "last-allocated", phase: "ready", version: 4, claimedAtMs: 200 },
            ]),
            releaseExpiredQueued: vi.fn<TicketDeadlineStore["releaseExpiredQueued"]>()
                .mockRejectedValueOnce(queuedFailure),
            terminateExpired: vi.fn<TicketDeadlineStore["terminateExpired"]>()
                .mockRejectedValueOnce(allocatedFailure)
                .mockResolvedValueOnce(undefined),
        };
        const publish: ReturnType<typeof vi.fn> = vi.fn();
        const lifecycle: TicketDeadlineService = new TicketDeadlineService(
            store,
            () => 1_000,
            () => "cleanup-id",
            { publish },
            (): boolean => false,
        );

        const result: Promise<number> = lifecycle.expireDue();
        await expect(result).rejects.toBeInstanceOf(AggregateError);
        await expect(result).rejects.toHaveProperty("errors", [queuedFailure, allocatedFailure]);
        expect(store.releaseExpiredQueued).toHaveBeenCalledWith("queued", 2, 1_000, "queue_timeout");
        expect(store.terminateExpired).toHaveBeenCalledTimes(2);
        expect(store.terminateExpired).toHaveBeenNthCalledWith(2, expect.objectContaining({
            id: "last-allocated",
            version: 4,
            reason: "lease_expired",
        }));
        expect(publish).toHaveBeenCalledExactlyOnceWith("ticket.terminated", "last-allocated");
    });
});
