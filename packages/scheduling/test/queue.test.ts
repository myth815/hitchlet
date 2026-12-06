import { expect, it, vi } from "vitest";
import {
    PlacementScheduler,
    type CandidateDecision,
    type PlacementCandidate,
    type PlacementCommit,
    type PreparedPlacement,
    type QueuedPlacement,
    type QueueAssessment,
} from "@hitchlet/scheduling/queue";

const matching: CandidateDecision = { matches: true, environmentMatches: true, reasonCodes: [] };

/**
 * Creates one candidate with a specified outcome under the write lock.
 * @param nodeId - Stable node identifier supplied by the inventory adapter.
 * @param result - Outcome when the candidate attempts its reservation.
 * @returns A package-level candidate with no persistence driver.
 */
function candidate(nodeId: string, result: PlacementCommit): PlacementCandidate
{
    const commit: PreparedPlacement["commit"] = vi.fn<PreparedPlacement["commit"]>().mockResolvedValue(result);
    return {
        nodeId,
        assess: vi.fn<PlacementCandidate["assess"]>().mockResolvedValue(matching),
        prepare: vi.fn<PlacementCandidate["prepare"]>().mockResolvedValue({
            kind: "eligible",
            reservation: { commit },
        }),
    };
}

it("continues in order after the first candidate loses its transaction fence", async () =>
{
    const recordAssessment: QueuedPlacement["recordAssessment"] = vi.fn<QueuedPlacement["recordAssessment"]>();
    const ticket: QueuedPlacement = {
        ticketId: "original",
        candidates: vi.fn<QueuedPlacement["candidates"]>().mockResolvedValue([
            candidate("first", { kind: "changed", reasons: ["capacity_changed"] }),
            candidate("second", { kind: "reserved" }),
        ]),
        recordAssessment,
    };
    let issued: number = 0;
    const scheduler: PlacementScheduler = new PlacementScheduler(
        { queued: async (): Promise<readonly QueuedPlacement[]> => [ticket] },
        (): number => 1_000,
        (): string => String(++issued),
    );
    await expect(scheduler.reserveNext()).resolves.toEqual({ ticketId: "original", allocationId: "5", nodeId: "second" });
    expect(recordAssessment).not.toHaveBeenCalled();
});

it("records deduplicated blockers and counts each matching node only once", async () =>
{
    const recordAssessment: QueuedPlacement["recordAssessment"] = vi.fn<QueuedPlacement["recordAssessment"]>();
    const candidates: readonly PlacementCandidate[] = [
        candidate("same-node", { kind: "changed", reasons: ["capacity_changed", "capacity_changed"] }),
        candidate("same-node", { kind: "changed", reasons: ["capacity_changed", "admission_paused"] }),
    ];
    const ticket: QueuedPlacement = {
        ticketId: "original",
        candidates: vi.fn<QueuedPlacement["candidates"]>().mockResolvedValue(candidates),
        recordAssessment,
    };
    const scheduler: PlacementScheduler = new PlacementScheduler(
        { queued: async (): Promise<readonly QueuedPlacement[]> => [ticket] },
        (): number => 1_000,
        (): string => "fixture",
    );
    await expect(scheduler.reserveNext()).resolves.toBeNull();
    const assessment: QueueAssessment = {
        reasonCodes: ["capacity_changed", "admission_paused"],
        matchingNodeCount: 1,
        availability: "temporarily_unavailable",
    };
    expect(recordAssessment).toHaveBeenCalledExactlyOnceWith(assessment, 1_000);
});
