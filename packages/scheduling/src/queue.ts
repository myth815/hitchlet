import type {
    PlacementAllocation,
    PlacementIntent,
    PlacementReservationOutcome as PlacementCommit,
    TicketPlacementAssessment as QueueAssessment,
    TicketReservation,
} from "@hitchlet/contracts/ticket-admission";
import { availability, type CandidateDecision } from "./placement.js";

export type {
    PlacementAllocation,
    PlacementIntent,
    PlacementReservationOutcome as PlacementCommit,
    TicketPlacementAssessment as QueueAssessment,
    TicketReservation,
} from "@hitchlet/contracts/ticket-admission";

/** Maximum duration of one demand wake attempt, bounded by the Ticket deadline. */
export const wakeAttemptMs: number = 120_000;

/** Queue entry with its adapter's candidate and assessment operations. */
export interface QueuedPlacement
{
    /** Original Ticket identifier. */
    readonly ticketId: string;
    /** Absolute deadline for this Ticket's queue window. */
    readonly queueDeadlineMs: number;

    /**
     * Reads eligible inventory in its authoritative candidate order.
     * @param now - Time used for observation freshness.
     * @returns Candidates to evaluate against the frozen Ticket request.
     */
    candidates(now: number): Promise<readonly PlacementCandidate[]>;

    /**
     * Records the assessment while the original queued version remains current.
     * @param assessment - Reasons and number of matching nodes.
     * @param now - Time used to evaluate the candidates.
     */
    recordAssessment(assessment: QueueAssessment, now: number): Promise<void>;
}

/** One typed candidate and the adapter effects bound to its observed snapshot. */
export interface PlacementCandidate
{
    /** Includes the preference of any backing ancestor. */
    readonly standby?: boolean;
    /** A matching cold candidate may request a wake without a reservation. */
    readonly wakeForDemand?: boolean;
    /** Node represented by the candidate. */
    readonly nodeId: string;

    /**
     * Applies the frozen request and current host observations.
     * @returns Structural fit and live admission blockers.
     */
    assess(): Promise<CandidateDecision>;

    /**
     * Checks capacity, quota and other live reservation blockers.
     * @returns The current candidate preparation result.
     */
    prepare(): Promise<PlacementPreparation>;
}

/** Result of rechecking the required reservation facts. */
export type PlacementPreparation = BlockedPlacement | EligiblePlacement | WaitingPlacement;

/** One wake request now covers the queued demand. */
interface WaitingPlacement
{
    /** No lease, allocation, claim or provisioning intent exists yet. */
    readonly kind: "waking";
}

/** Required conditions were absent at the time of the reservation check. */
interface BlockedPlacement
{
    /** The candidate cannot proceed. */
    readonly kind: "blocked";
    /** Reasons found by the live check. */
    readonly reasons: readonly string[];
}

/** The candidate can attempt a write against the observed version. */
interface EligiblePlacement
{
    /** The candidate can enter the reservation transaction. */
    readonly kind: "eligible";
    /** Commit capability tied to this candidate snapshot. */
    readonly reservation: PreparedPlacement;
}

/** Commit operation bound to the candidate and the same read snapshot. */
export interface PreparedPlacement
{
    /**
     * Tries to atomically reserve capacity, append the contract command and save the original execution intent.
     * @param intent - Identifiers for the allocation and all of its durable companions.
     * @returns Whether the reservation won, or newly observed blockers when the snapshot changed.
     */
    commit(intent: PlacementIntent): Promise<PlacementCommit>;
}

/** Source of queued Tickets according to the persisted scheduling order. */
export interface PlacementQueue
{
    /**
     * Reads queued Tickets that are still within their windows.
     * @param now - Time used by this scheduling pass.
     * @returns Original Tickets in the store's scheduling order.
     */
    queued(now: number): Promise<readonly QueuedPlacement[]>;
}

/** Reserves the first eligible candidate using an adapter that owns the transaction. */
export class PlacementScheduler
{
    /**
     * Receives the ordered queue and sources of time and original identities.
     * @param queue - Candidates and commits for one queued Ticket.
     * @param now - Clock used for the whole pass.
     * @param id - Generator for original reservation identities.
     */
    public constructor(
        private readonly queue: PlacementQueue,
        private readonly now: () => number,
        private readonly id: () => string,
    )
    {
    }

    /**
     * Reserves the next eligible queued Ticket, or records assessments when no placement won.
     * @returns Successful reservation, if any.
     */
    public async reserveNext(): Promise<TicketReservation | null>
    {
        const now: number = this.now();
        const tickets: readonly QueuedPlacement[] = await this.queue.queued(now);
        for (const ticket of tickets)
        {
            const reservation: TicketReservation | null = await this.reserveTicket(ticket, now);
            if (reservation)
            {
                return reservation;
            }
        }

        return null;
    }

    /**
     * Evaluates candidates in order and attempts to commit each eligible one.
     * @param ticket - Versioned Ticket projected for queue placement.
     * @param now - Timestamp shared by the pass.
     * @returns Successful reservation, if any.
     */
    private async reserveTicket(ticket: QueuedPlacement, now: number): Promise<TicketReservation | null>
    {
        const matchingNodes: Set<string> = new Set<string>();
        const reasons: Set<string> = new Set<string>();
        let environmentMatches: boolean = false;

        const candidates: readonly PlacementCandidate[] = await ticket.candidates(now);
        const preferReady: boolean = ticket.queueDeadlineMs - this.now() <= wakeAttemptMs;
        for (const candidate of candidates.toSorted(preferReady ? compareReadiness : comparePowerPreference))
        {
            const decision: CandidateDecision = await candidate.assess();
            environmentMatches ||= decision.environmentMatches;
            if (decision.matches)
            {
                matchingNodes.add(candidate.nodeId);
            }

            const blockers: readonly string[] = candidate.wakeForDemand
                ? decision.reasonCodes.filter(requiresBeforeWake) : decision.reasonCodes;
            if (blockers.length > 0)
            {
                collect(reasons, blockers);
                continue;
            }

            const preparation: PlacementPreparation = await candidate.prepare();
            if (preparation.kind === "blocked")
            {
                collect(reasons, preparation.reasons);
                continue;
            }

            if (preparation.kind === "waking")
            {
                reasons.add("waiting_for_power");
                break;
            }
            const ids: PlacementAllocation = { allocationId: this.id(), claimId: this.id() };
            const result: PlacementCommit = await preparation.reservation.commit({
                ...ids,
                leaseId: this.id(),
                operationId: this.id(),
            });
            if (result.kind === "reserved")
            {
                return { ticketId: ticket.ticketId, allocationId: ids.allocationId, nodeId: candidate.nodeId };
            }

            collect(reasons, result.reasons.length > 0 ? result.reasons : ["reservation_conflict"]);
        }

        await ticket.recordAssessment({
            reasonCodes: reasons.size > 0 ? [...reasons] : ["no_matching_nodes"],
            matchingNodeCount: matchingNodes.size,
            availability: availability(environmentMatches, false),
        }, now);
        return null;
    }
}

/**
 * Appends reasons while preserving their first occurrence.
 * @param reasons - Set receiving the additional reasons.
 * @param additions - Reason codes in observation order.
 */
function collect(reasons: Set<string>, additions: readonly string[]): void
{
    for (const reason of additions)
    {
        reasons.add(reason);
    }
}

/**
 * Orders regular hosts before standby hosts and ready targets before cold ones within each group.
 * @param left - Earlier candidate in the original stable inventory order.
 * @param right - Later candidate.
 * @returns A stable ordering with no change for ties.
 */
export function comparePowerPreference(left: PlacementCandidate, right: PlacementCandidate): number
{
    return Number(Boolean(left.standby)) - Number(Boolean(right.standby))
        || Number(Boolean(left.wakeForDemand)) - Number(Boolean(right.wakeForDemand));
}

/**
 * Uses ready capacity first when the remaining window cannot cover a full wake attempt.
 * @param left - Earlier candidate in inventory order.
 * @param right - Later candidate.
 * @returns Cold candidates remain eligible after all ready candidates.
 */
function compareReadiness(left: PlacementCandidate, right: PlacementCandidate): number
{
    return Number(Boolean(left.wakeForDemand)) - Number(Boolean(right.wakeForDemand))
        || comparePowerPreference(left, right);
}

/** Live observations that can only be refreshed after starting the target. */
const afterWake: Set<string> = new Set<string>([
    "machine_power_unavailable", "node_health_unavailable", "node_observation_stale", "runtime_disk_unknown",
    "human_presence_unknown", "human_presence_limited_capacity",
]);

/**
 * Keeps every structural, entitlement, maintenance and resource blocker.
 * @param reason - Existing placement reason.
 * @returns True when waking cannot resolve it.
 */
export function requiresBeforeWake(reason: string): boolean
{
    return !afterWake.has(reason);
}
