import { describe, expect, it, vi } from "vitest";
import { ConsumerTicketLifecycle } from "../src/automatic-leases.js";
import type { AutomaticLeaseCandidate, AutomaticLeaseCriteria } from "../src/renewal-store.js";
import type { LeaseService } from "../src/renewals.js";

describe("automatic lease reconciliation", () =>
{
    it("processes an independent Ticket even when an earlier Ticket cannot be read", async () =>
    {
        const failure: Error = new Error("first Ticket could not be read");
        const maintainAutomatically: ReturnType<typeof vi.fn<LeaseService["maintainAutomatically"]>> =
            vi.fn<LeaseService["maintainAutomatically"]>()
            .mockRejectedValueOnce(failure)
            .mockResolvedValueOnce(undefined);
        const lifecycle: ConsumerTicketLifecycle = new ConsumerTicketLifecycle({
            /**
             * Supplies the candidates from the same scan.
             * @param _criteria - Candidate selection criteria supplied by Lease.
             * @returns The ordered test candidates.
             */
            async automaticCandidates(_criteria: AutomaticLeaseCriteria): Promise<readonly AutomaticLeaseCandidate[]>
            {
                return [
                    candidate("a", "first", 1, 4),
                    candidate("b", "second", 2, 5),
                ];
            },
        }, { maintainAutomatically }, () => 10_000);
        await expect(lifecycle.reconcile()).rejects.toBe(failure);
        expect(maintainAutomatically).toHaveBeenNthCalledWith(2, "b", "second", {
            generation: 2,
            expectedLeaseVersion: 5,
        });
    });

    it("passes Lease-owned scan criteria and skips renewals outside their lead window", async () =>
    {
        const maintainAutomatically: ReturnType<typeof vi.fn<LeaseService["maintainAutomatically"]>> =
            vi.fn<LeaseService["maintainAutomatically"]>().mockResolvedValue(undefined);
        let criteria: AutomaticLeaseCriteria | undefined;
        const lifecycle: ConsumerTicketLifecycle = new ConsumerTicketLifecycle({
            /**
             * Captures Lease-owned criteria and returns an in-window and out-of-window renewal.
             * @param input - Selective scan criteria.
             * @returns The test candidates.
             */
            async automaticCandidates(input: AutomaticLeaseCriteria): Promise<readonly AutomaticLeaseCandidate[]>
            {
                criteria = input;
                return [
                    candidate("a", "due", 1, 4, { claimedAtMs: 10_000, expiresAtMs: 12_000 }),
                    candidate("b", "long-ttl-due", 2, 5, { claimedAtMs: 10_000, expiresAtMs: 29_000, requestedSeconds: 60 }),
                    candidate("c", "short-ttl-not-due", 3, 6, { claimedAtMs: 10_000, expiresAtMs: 13_000, requestedSeconds: 1 }),
                    candidate("d", "later", 4, 7, { claimedAtMs: 10_000, expiresAtMs: 50_000 }),
                ];
            },
        }, { maintainAutomatically }, () => 10_000);

        await lifecycle.reconcile();

        expect(criteria).toEqual({
            nowMs: 10_000,
            minimumAdvanceMs: 2_000,
            advancePerRequestedSecondMs: 500,
            maximumAdvanceMs: 30_000,
        });
        expect(maintainAutomatically).toHaveBeenCalledTimes(2);
        expect(maintainAutomatically).toHaveBeenCalledWith("a", "due", {
            generation: 1,
            expectedLeaseVersion: 4,
        });
        expect(maintainAutomatically).toHaveBeenCalledWith("b", "long-ttl-due", {
            generation: 2,
            expectedLeaseVersion: 5,
        });
    });
});

/**
 * Creates one fully populated candidate for automatic Lease policy tests.
 * @param consumerId - Owner identity.
 * @param ticketId - Ticket identity.
 * @param generation - Allocation generation.
 * @param leaseVersion - Current Lease revision.
 * @param overrides - Candidate facts to replace for the scenario.
 * @returns The candidate used by the reconciliation lane.
 */
function candidate(
    consumerId: string,
    ticketId: string,
    generation: number,
    leaseVersion: number,
    overrides: Partial<AutomaticLeaseCandidate> = {},
): AutomaticLeaseCandidate
{
    return {
        consumerId,
        ticketId,
        generation,
        leaseVersion,
        claimedAtMs: null,
        claimByMs: 20_000,
        expiresAtMs: 60_000,
        renewUntilMs: 200_000,
        startsAtMs: 0,
        automaticHorizonSeconds: 100,
        requestedSeconds: 20,
        ...overrides,
    };
}
