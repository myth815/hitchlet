import { availability, type CandidateDecision } from "./placement.js";

/** Placement of a Ticket that won the original reservation transaction. */
export interface TicketReservation
{
    /** Original queued Ticket. */
    readonly ticketId: string;
    /** Newly reserved allocation. */
    readonly allocationId: string;
    /** Node selected for the allocation. */
    readonly nodeId: string;
}

/** Final assessment of an unchanged queued Ticket. */
export interface QueueAssessment
{
    /** Ordered, deduplicated reasons explaining current availability. */
    readonly reasonCodes: readonly string[];
    /** Number of matching nodes, without counting several artifacts per node. */
    readonly matchingNodeCount: number;
    /** Whether the environment is supported and currently available. */
    readonly availability: ReturnType<typeof availability>;
}

/** Queue entry with its adapter's candidate and assessment operations. */
export interface QueuedPlacement
{
    /** Original Ticket identifier. */
    readonly ticketId: string;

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
export type PlacementPreparation = BlockedPlacement | EligiblePlacement;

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

/** Tentative identities assigned to one attempt before testing quota. */
export interface PlacementAllocation
{
    /** New allocation identifier. */
    readonly allocationId: string;
    /** Corresponding capacity claim identifier. */
    readonly claimId: string;
}

/** Identities for the lease and operation created with the allocation. */
export interface PlacementIntent extends PlacementAllocation
{
    /** Original lease attached to the new allocation. */
    readonly leaseId: string;
    /** Original provision intent brokered by the controller. */
    readonly operationId: string;
}

/** Result from the transaction that rechecks and attempts to record this reservation. */
export type PlacementCommit = ReservedPlacement | ChangedPlacement;

/** The reservation and its companion effects committed. */
interface ReservedPlacement
{
    /** The candidate won the versioned transaction. */
    readonly kind: "reserved";
}

/** The candidate's original facts changed before it could reserve. */
interface ChangedPlacement
{
    /** A version or admission fence prevented the reservation. */
    readonly kind: "changed";
    /** Blockers seen when reading the current reservation facts. */
    readonly reasons: readonly string[];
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

        for (const candidate of await ticket.candidates(now))
        {
            const decision: CandidateDecision = await candidate.assess();
            environmentMatches ||= decision.environmentMatches;
            if (decision.matches)
            {
                matchingNodes.add(candidate.nodeId);
            }

            if (decision.reasonCodes.length > 0)
            {
                collect(reasons, decision.reasonCodes);
                continue;
            }

            const ids: PlacementAllocation = { allocationId: this.id(), claimId: this.id() };
            const preparation: PlacementPreparation = await candidate.prepare();
            if (preparation.kind === "blocked")
            {
                collect(reasons, preparation.reasons);
                continue;
            }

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
