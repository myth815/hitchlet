import type { TerminalReason, TicketState } from "@hitchlet/contracts";
import {
    TicketLifecycleAction,
    type ConsumerTicketProgress,
    type FirstUseTimeoutTransition,
    type IssuedTicket,
    type TicketLifecycleSnapshot,
    type TicketPhaseTransition,
    type TicketTerminationTransition,
} from "@hitchlet/contracts/ticket-lifecycle";

const deliveryFailures: ReadonlySet<TerminalReason> = new Set<TerminalReason>([
    "queue_timeout",
    "provision_timeout",
    "provision_failed",
    "unclaimed_timeout",
    "resource_lost",
]);

/** The allowed source and target phase of a first termination. */
type TerminationPhases =
    | Pick<TicketPhaseTransition<TicketLifecycleAction.End, "queued", "released">, "from" | "to">
    | Pick<TicketPhaseTransition<TicketLifecycleAction.End, "reserved" | "provisioning" | "ready", "releasing">, "from" | "to">;

/** Owns phase decisions for one Ticket revision; its plans carry the original write fences. */
export class TicketLifecycle
{
    /** Committed facts inspected by every action on this Ticket revision. */
    private readonly snapshot: TicketLifecycleSnapshot;

    /**
     * Restores the operational lifecycle from committed Ticket and first-use facts.
     * @param snapshot - Facts from the same observed Ticket revision.
     */
    public constructor(snapshot: TicketLifecycleSnapshot)
    {
        this.snapshot = { ...snapshot };
    }

    /**
     * Establishes the first committed state for an accepted application.
     * @param ticketId - Original identity allocated for the successful application.
     * @returns Admission plan to commit with the Foundation offer and original receipt.
     */
    public static issue(ticketId: string): IssuedTicket
    {
        return { action: TicketLifecycleAction.Issue, ticketId, phase: "queued", version: 1 };
    }

    /**
     * Identifies whether a live Ticket can close directly or must await physical return.
     * @param phase - Operational phase of the original Ticket.
     * @returns The source and target for the first terminal decision.
     * @throws {Error} The Ticket already has a terminal decision.
     */
    public static terminationPhases(phase: TicketState): TerminationPhases
    {
        if (phase === "released" || phase === "releasing")
        {
            throw new Error("Ticket already has a terminal decision");
        }
        return phase === "queued" ? { from: phase, to: "released" } : { from: phase, to: "releasing" };
    }

    /**
     * Determines whether this committed Ticket accepts its first terminal action.
     * @returns Whether the Ticket is still active and may be ended.
     */
    public canEnd(): boolean
    {
        return this.snapshot.phase !== "released" && this.snapshot.phase !== "releasing";
    }

    /**
     * Reserves an accepted Ticket that is still waiting for placement.
     * @returns The phase change to commit with capacity and the original provision operation.
     */
    public reserve(): TicketPhaseTransition<TicketLifecycleAction.Reserve, "queued", "reserved">
    {
        return this.advance(TicketLifecycleAction.Reserve, "queued", "reserved");
    }

    /**
     * Starts preparing the Environment bound to the original reservation.
     * @returns The phase change fenced by the reserved Ticket revision.
     */
    public beginProvisioning(): TicketPhaseTransition<TicketLifecycleAction.BeginProvisioning, "reserved", "provisioning">
    {
        return this.advance(TicketLifecycleAction.BeginProvisioning, "reserved", "provisioning");
    }

    /**
     * Records a verified Environment handoff before the Lease is first used.
     * @returns The phase change to commit with the Environment, capacity and Lease window.
     */
    public confirmDelivery(): TicketPhaseTransition<TicketLifecycleAction.ConfirmDelivery, "provisioning", "ready">
    {
        return this.advance(TicketLifecycleAction.ConfirmDelivery, "provisioning", "ready");
    }

    /**
     * Ends a Ticket and chooses the stable reason for withdrawing or returning it.
     * @param reason - An explicit cancellation, return or administrative reason, when supplied.
     * @returns Direct closure or a cleanup intent with the facts used for the decision.
     * @remarks An implicit end on a ready Ticket compares first use as well as Ticket version when committed.
     */
    public end(reason?: TerminalReason): TicketTerminationTransition
    {
        const claimed: boolean = this.snapshot.firstUseConfirmed === true;
        return this.terminate(
            TicketLifecycleAction.End,
            reason ?? (this.snapshot.phase === "ready" && claimed ? "consumer_release" : "consumer_cancel"),
            reason === undefined && this.snapshot.phase === "ready" ? claimed : undefined,
        );
    }

    /**
     * Ends a due Ticket using the kind of deadline applicable to its current phase.
     * @returns The proposed termination; the transaction rechecks whether that deadline is due.
     */
    public expire(): TicketTerminationTransition
    {
        const { phase, firstUseConfirmed }: TicketLifecycleSnapshot = this.snapshot;
        const claimed: boolean = firstUseConfirmed === true;
        const reason: TerminalReason = phase === "queued" ? "queue_timeout"
            : phase === "ready" ? (claimed ? "lease_expired" : "unclaimed_timeout")
            : "provision_timeout";
        return this.terminate(TicketLifecycleAction.Expire, reason, phase === "ready" ? claimed : undefined);
    }

    /**
     * Determines whether a timed-out first-use decision ends this Ticket.
     * @returns The return transition for a delivered and still unclaimed Ticket.
     */
    public firstUseTimedOut(): FirstUseTimeoutTransition | undefined
    {
        if (this.snapshot.phase !== "ready" || this.snapshot.firstUseConfirmed !== false)
        {
            return undefined;
        }
        return {
            ...this.advance(TicketLifecycleAction.Expire, "ready", "releasing"),
            reason: "lease_expired",
            expectedFirstUse: false,
        };
    }

    /**
     * Completes a Ticket return backed by the verified original allocation cleanup.
     * @returns A phase change to commit with released capacity and the revoked Lease.
     */
    public confirmReturn(): TicketPhaseTransition<TicketLifecycleAction.ConfirmReturn, "releasing", "released">
    {
        return this.advance(TicketLifecycleAction.ConfirmReturn, "releasing", "released");
    }

    /**
     * Derives the consumer-visible progress without changing a committed Ticket.
     * @param leasePermitsUse - Usability already determined by the Lease policy.
     * @param pendingReason - Optional scheduling explanation from the current read.
     * @returns A status and explanation appropriate to delivery, use or return.
     */
    public consumerProgress(leasePermitsUse: boolean, pendingReason?: string): ConsumerTicketProgress
    {
        const { phase, firstUseConfirmed, terminalReason }: TicketLifecycleSnapshot = this.snapshot;
        if (phase === "released")
        {
            return {
                status: terminalReason && deliveryFailures.has(terminalReason) ? "failed" : "closed",
                ...(terminalReason ? { reason: terminalReason } : {}),
            };
        }
        if (phase === "ready" && leasePermitsUse)
        {
            return { status: "ready" };
        }
        if (phase === "releasing" || (phase === "ready" && firstUseConfirmed))
        {
            return { status: "closing", ...(terminalReason ? { reason: terminalReason } : {}) };
        }
        return {
            status: "pending",
            progress: phase === "queued" ? "queued" : "preparing",
            ...(pendingReason ? { reason: pendingReason } : {}),
        };
    }

    /**
     * Builds a legal termination with all facts needed for a guarded write.
     * @param action - End requested by a participant or expiry decided by Hitchlet.
     * @param reason - Stable reason for the first terminal transition.
     * @param expectedFirstUse - First-use state behind the decision, when applicable.
     * @returns A direct queued closure or a versioned cleanup intent.
     * @throws {Error} The Ticket already has a terminal decision.
     */
    private terminate(action: TicketLifecycleAction.End | TicketLifecycleAction.Expire, reason: TerminalReason, expectedFirstUse: boolean | undefined): TicketTerminationTransition
    {
        const { phase, ticketId, version }: TicketLifecycleSnapshot = this.snapshot;
        const phases: TerminationPhases = TicketLifecycle.terminationPhases(phase);
        return {
            ...phases, action, ticketId, expectedVersion: version, reason,
            ...(expectedFirstUse === undefined ? {} : { expectedFirstUse }),
        };
    }

    /**
     * Fences a single legal operational phase change to the restored Ticket.
     * @param action - Lifecycle action requesting the change.
     * @param from - Required current phase.
     * @param to - Phase to record if the write wins.
     * @returns The guarded transition plan for the next transaction.
     * @throws {Error} The current phase does not support this action.
     */
    private advance<Action extends TicketLifecycleAction, From extends TicketState, To extends TicketState>(action: Action, from: From, to: To): TicketPhaseTransition<Action, From, To>
    {
        if (this.snapshot.phase !== from)
        {
            throw new Error(`Ticket action ${action} requires ${from}, found ${this.snapshot.phase}`);
        }
        return { action, ticketId: this.snapshot.ticketId, from, to, expectedVersion: this.snapshot.version };
    }
}
