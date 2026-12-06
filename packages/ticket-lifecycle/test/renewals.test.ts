import { describe, expect, it, vi } from "vitest";
import { LeaseService } from "../src/renewals.js";
import type { PendingRenewal, RenewalStore } from "../src/renewal-store.js";

/**
 * Creates a pending decision eligible for confirmation.
 * @param id - Original proposal identity.
 * @returns Pending renewal facts for one Ticket.
 */
function pendingRenewal(id: string): PendingRenewal
{
    return {
        id,
        ticketId: `ticket-${id}`,
        consumerId: "consumer",
        leaseId: `lease-${id}`,
        phase: "ready",
        state: "active",
        grantRevoked: false,
        executionMode: "simulator",
        generation: 1,
        version: 2,
        expectedVersion: 2,
        proposedVersion: 3,
        claimBy: null,
        claimedAt: 500,
        expiresAt: 8_000,
        renewUntil: 20_000,
        proposedExpiresAt: 10_000,
        decisionDeadline: 4_000,
        initial: false,
    };
}

/**
 * Connects the real scan to an ordered batch and a simulated confirmation store.
 * @param proposals - Pending decisions in storage order.
 * @param confirm - Simulated outcome of the existing confirmation transaction.
 * @returns Lease service using the fixed decision clock.
 */
function leaseService(proposals: readonly PendingRenewal[], confirm: RenewalStore["confirm"]): LeaseService
{
    const store: RenewalStore = {
        context: vi.fn<RenewalStore["context"]>(),
        replay: vi.fn<RenewalStore["replay"]>(),
        propose: vi.fn<RenewalStore["propose"]>(),
        hasPending: vi.fn<RenewalStore["hasPending"]>(),
        pending: vi.fn<RenewalStore["pending"]>().mockResolvedValue(proposals),
        confirm,
        rejectChanged: vi.fn<RenewalStore["rejectChanged"]>(),
        rejectExpired: vi.fn<RenewalStore["rejectExpired"]>(),
        read: vi.fn<RenewalStore["read"]>(),
    };
    return new LeaseService(store, (): number => 1_000);
}

describe("LeaseService pending renewal reconciliation", () =>
{
    it("confirms a later renewal before surfacing an earlier transaction failure", async () =>
    {
        const failure: Error = new Error("first renewal could not be confirmed");
        const confirm: ReturnType<typeof vi.fn<RenewalStore["confirm"]>> = vi.fn<RenewalStore["confirm"]>()
            .mockRejectedValueOnce(failure)
            .mockResolvedValueOnce(true);
        const service: LeaseService = leaseService([pendingRenewal("first"), pendingRenewal("second")], confirm);

        await expect(service.reconcilePending()).rejects.toBe(failure);
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(confirm).toHaveBeenNthCalledWith(1, expect.objectContaining({ renewalId: "first" }));
        expect(confirm).toHaveBeenNthCalledWith(2, expect.objectContaining({ renewalId: "second" }));
    });

    it("preserves every original failure in scan order after processing the remaining renewals", async () =>
    {
        const firstFailure: Error = new Error("first renewal transaction failed");
        const lastFailure: Error = new Error("last renewal transaction failed");
        const confirm: ReturnType<typeof vi.fn<RenewalStore["confirm"]>> = vi.fn<RenewalStore["confirm"]>()
            .mockRejectedValueOnce(firstFailure)
            .mockResolvedValueOnce(true)
            .mockRejectedValueOnce(lastFailure);
        const service: LeaseService = leaseService(
            [pendingRenewal("first"), pendingRenewal("second"), pendingRenewal("third")],
            confirm,
        );

        const result: Promise<number> = service.reconcilePending();
        await expect(result).rejects.toBeInstanceOf(AggregateError);
        await expect(result).rejects.toMatchObject({ errors: [firstFailure, lastFailure] });
        expect(confirm).toHaveBeenCalledTimes(3);
    });
});
