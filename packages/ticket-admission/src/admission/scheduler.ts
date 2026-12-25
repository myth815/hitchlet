import type {
    PlacementCandidateFacts,
    PlacementIntent,
    PlacementQuota,
    PlacementReservationCheck,
    PlacementReservationOutcome,
    QueuedTicketPlacement,
    TicketPlacement,
    TicketPlacementMatcher,
    TicketPlacementPersistence,
    TicketReservation,
} from "@hitchlet/contracts/ticket-admission";
import { TicketLifecycle } from "@hitchlet/tickets";
import {
    PlacementScheduler,
    type PlacementCandidate,
    type PlacementPreparation,
    type PlacementQueue,
    type QueueAssessment,
    type QueuedPlacement,
} from "@hitchlet/scheduling/queue";

/** Advisory facts reused until an attempt can change the Node or pool revision. */
interface PlacementMatchScope
{
    /** Current pass-local matcher. */
    matcher: TicketPlacementMatcher;
    /**
     * Discards earlier observations after a conflicting reservation or wake.
     */
    invalidate(): void;
}

/** Installation identity, clock and Ticket policy used by the scheduler. */
export interface TicketSchedulerOptions
{
    /** Source installation recorded with the original provision operation. */
    readonly installationId: string | undefined;
    /** Controller epoch recorded with the original provision operation. */
    readonly controllerEpoch: number | undefined;
    /**
     * Reads the clock once for a placement pass or plan binding.
     * @returns Current Unix time in milliseconds.
     */
    readonly now: () => number;
    /**
     * Generates an identity for one durable reservation record.
     * @returns The new identity.
     */
    readonly id: () => string;
    /**
     * Computes the final provisioning deadline using the installed Ticket policy.
     * @param now - Timestamp of the placement pass.
     * @param timeoutSeconds - Approved duration in the frozen request.
     * @returns Deadline in Unix milliseconds.
     */
    readonly provisioningDeadline: (now: number, timeoutSeconds: number) => number;
}

/** Schedules frozen Tickets and authorizes their provision plans through Contract ports. */
export class TicketScheduler implements PlacementQueue, TicketPlacement
{
    /** Ordered decision loop shared by all installation types. */
    private readonly placements: PlacementScheduler;

    /**
     * Creates the scheduler for one Controller installation.
     * @param store - Authoritative placement facts and atomic reservation port.
     * @param matching - Candidate assessment shared with admission previews.
     * @param options - Installation identity, Ticket policy, time and ID sources.
     */
    public constructor(
        private readonly store: TicketPlacementPersistence,
        private readonly matching: TicketPlacementMatcher,
        private readonly options: TicketSchedulerOptions,
    )
    {
        this.placements = new PlacementScheduler(this, options.now, options.id);
    }

    /**
     * Attempts to reserve the next eligible Ticket.
     * @returns The committed allocation or null when no Ticket can proceed.
     */
    public reserveNext(): Promise<TicketReservation | null>
    {
        return this.placements.reserveNext();
    }

    /**
     * Composes queue entries with candidate assessment and the recording port.
     * @param now - Time shared across this placement pass.
     * @returns Queued Tickets in the authoritative scheduling order.
     */
    public async queued(now: number): Promise<readonly QueuedPlacement[]>
    {
        const tickets: readonly QueuedTicketPlacement[] = await this.store.queuedTickets(now);
        const matcher: () => TicketPlacementMatcher = () => this.matching.forSchedulingPass?.(now) ?? this.matching;
        const scope: PlacementMatchScope = {
            matcher: matcher(),
            invalidate: (): void =>
            {
                scope.matcher = matcher();
            },
        };
        return tickets.map((ticket: QueuedTicketPlacement) => this.queuedPlacement(ticket, scope));
    }

    /**
     * Binds candidate reading and final assessment to the observed Ticket version.
     * @param ticket - Frozen queued Ticket.
     * @param scope - Advisory reads for this placement pass.
     * @returns Queue entry ready for the independent placement algorithm.
     */
    private queuedPlacement(ticket: QueuedTicketPlacement, scope: PlacementMatchScope): QueuedPlacement
    {
        return {
            ticketId: ticket.ticketId,
            queueDeadlineMs: ticket.queueDeadlineMs,
            candidates: this.candidates.bind(this, ticket, scope),
            recordAssessment: this.recordAssessment.bind(this, ticket),
        };
    }

    /**
     * Stores the candidate assessment against the same queued version.
     * @param ticket - Frozen queued Ticket.
     * @param assessment - Final availability and reasons.
     * @param now - Time shared across this placement pass.
     */
    private async recordAssessment(ticket: QueuedTicketPlacement, assessment: QueueAssessment, now: number): Promise<void>
    {
        if (!ticket.hasAssessment?.(assessment))
        {
            await this.store.setSchedulingReason(ticket.ticketId, ticket.version, now, assessment);
        }
    }

    /**
     * Finds and binds the candidates allowed by the frozen application.
     * @param ticket - Frozen queued Ticket.
     * @param scope - Advisory reads for this placement pass.
     * @param now - Time shared across this placement pass.
     * @returns Candidates checked against the application's recorded authorization.
     */
    private async candidates(ticket: QueuedTicketPlacement, scope: PlacementMatchScope, now: number): Promise<readonly PlacementCandidate[]>
    {
        const candidates: readonly PlacementCandidateFacts[] =
            await scope.matcher.findCandidates(ticket.contract, ticket.imageVersionId);
        return candidates.map(this.placementCandidate.bind(this, ticket, now, scope));
    }

    /**
     * Binds assessment and reservation preparation for a single candidate.
     * @param ticket - Frozen queued Ticket.
     * @param now - Time shared across this placement pass.
     * @param scope - Advisory reads for this placement pass.
     * @param candidate - Current versioned inventory observations.
     * @returns Candidate for the placement algorithm to assess and attempt.
     */
    private placementCandidate(ticket: QueuedTicketPlacement, now: number, scope: PlacementMatchScope, candidate: PlacementCandidateFacts): PlacementCandidate
    {
        return {
            nodeId: candidate.nodeId,
            standby: candidate.power.standby,
            wakeForDemand: candidate.power.wakeForDemand,
            assess: () => scope.matcher.decide(
                candidate,
                ticket.contract,
                ticket.networkRevisionId,
                ticket.frozenSelection,
                now,
            ),
            prepare: this.prepare.bind(this, ticket, candidate, now, scope),
        };
    }

    /**
     * Checks current quota and blockers before an authoritative reservation.
     * @param ticket - Frozen queued Ticket.
     * @param candidate - Current versioned inventory observations.
     * @param now - Time shared across this placement pass.
     * @param scope - Advisory observations that may become stale after an authoritative attempt.
     * @returns Current blockers or the commit bound to the observed placement.
     */
    private async prepare(ticket: QueuedTicketPlacement, candidate: PlacementCandidateFacts, now: number, scope: PlacementMatchScope): Promise<PlacementPreparation>
    {
        const quota: PlacementQuota | undefined = await this.store.consumerQuota(ticket.consumerId);
        if (quota === undefined)
        {
            return { kind: "blocked", reasons: ["consumer_quota_unavailable"] };
        }

        const check: PlacementReservationCheck = {
            consumerId: ticket.consumerId,
            ticketId: ticket.ticketId,
            nodeId: candidate.nodeId,
            artifactId: String(candidate.artifact?.id ?? null),
            requested: ticket.contract.resources.request,
            consumerLimits: quota.limits,
        };
        const blockers: string[] = await this.store.reservationBlockers(check);
        if (blockers.length > 0)
        {
            return { kind: "blocked", reasons: blockers };
        }

        // The next Ticket must see the winning Node/pool revision even when this Ticket loses its CAS.
        scope.invalidate();
        if (candidate.power.wakeForDemand)
        {
            const waiting: boolean = await this.store.requestWake(ticket, candidate, check, quota, now);
            return waiting ? { kind: "waking" } : { kind: "blocked", reasons: ["wake_unavailable"] };
        }
        return {
            kind: "eligible",
            reservation: { commit: this.commit.bind(this, ticket, candidate, check, quota, now) },
        };
    }

    /**
     * Commits a reservation and its original operation under the observed facts.
     * @param ticket - Frozen queued Ticket.
     * @param candidate - Current versioned inventory observations.
     * @param check - Observed quota and capacity facts.
     * @param quota - Original quota revision and fence.
     * @param now - Time shared across this placement pass.
     * @param intent - Identities of the new records for this placement.
     * @returns Successful reservation or blockers when facts changed.
     */
    private commit(
        ticket: QueuedTicketPlacement,
        candidate: PlacementCandidateFacts,
        check: PlacementReservationCheck,
        quota: PlacementQuota,
        now: number,
        intent: PlacementIntent,
    ): Promise<PlacementReservationOutcome>
    {
        return this.store.reservePlacement({
            ...intent,
            check,
            ticket,
            transition: new TicketLifecycle({ ticketId: ticket.ticketId, phase: "queued", version: ticket.version }).reserve(),
            candidate,
            quota,
            now,
            installationId: this.options.installationId ?? null,
            controllerEpoch: this.options.controllerEpoch ?? 1,
            deadline: ticket.contract.lease.provisioningTimeoutSeconds === null ? null
                : this.options.provisioningDeadline(now, ticket.contract.lease.provisioningTimeoutSeconds),
        });
    }
}
