import { describe, expect, it, vi } from "vitest";
import { ConsumerTicketLifecycle } from "../src/automatic-leases.js";
import type { AutomaticLeaseCandidate } from "../src/renewal-store.js";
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
             * @returns The ordered test candidates.
             */
            async automaticCandidates(): Promise<readonly AutomaticLeaseCandidate[]>
            {
                return [
                    { consumerId: "a", ticketId: "first", generation: 1, leaseVersion: 4 },
                    { consumerId: "b", ticketId: "second", generation: 2, leaseVersion: 5 },
                ];
            },
        }, { maintainAutomatically });
        await expect(lifecycle.reconcile()).rejects.toBe(failure);
        expect(maintainAutomatically).toHaveBeenNthCalledWith(2, "b", "second", {
            generation: 2,
            expectedLeaseVersion: 5,
        });
    });
});
