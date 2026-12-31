import type { TerminalReason } from "@hitchlet/contracts";
import type { TicketPhase } from "../policy/lifecycle.js";
import type { TerminationContext } from "@hitchlet/contracts/ticket-operations";

/** A version fence lost to a concurrent Ticket change. */
export class TicketWriteConflict extends Error
{
    /**
     * Represents a conflicting write at the Ticket boundary.
     * @param cause - Original adapter error, when available.
     */
    public constructor(cause?: unknown)
    {
        super("Ticket write version changed", { cause });
        this.name = "TicketWriteConflict";
    }
}

/** Current lifecycle state on which termination will be attempted. */
export interface TicketEndTarget
{
    /** Phase observed before writing. */
    readonly phase: TicketPhase;
    /** Ticket version observed before writing. */
    readonly version: number;
    /** Allocation generation, when the Ticket has an allocation. */
    readonly generation: number | null;
    /** Whether first use was recorded when this snapshot was read. */
    readonly firstUseConfirmed: boolean;
    /**
     * Frozen acquire retention, read only when an execution-retention end needs it.
     * @returns Original persisted accepted retention intent.
     */
    readonly acceptedRetention?: () => unknown;
}

/** Ticket and placement needed to evaluate an operator's authority. */
export interface TicketRevocationTarget extends TicketEndTarget
{
    /** Ticket owner's stable identity. */
    readonly consumerId: string;
    /** Stable image identifier checked against the operator scope. */
    readonly imageId: string;
    /** Node with the current placement, if assigned. */
    readonly nodeId: string | null;
    /** Machine with the current placement, if assigned. */
    readonly machineId: string | null;
    /**
     * Reads the frozen request selection from the same Ticket snapshot on demand.
     * @returns Authorized node IDs frozen when the request was accepted, when supplied.
     */
    requestedNodeIds(): readonly string[] | undefined;
}

/** Either all resources of this kind or a finite set of stable IDs. */
export type TicketOperatorScope = "all" | readonly string[];

/** Current operator record projected for revocation. */
export interface TicketRevocationOperator
{
    /** Authorized image IDs. */
    readonly imageIds: TicketOperatorScope;
    /** Authorized node IDs. */
    readonly nodeIds: TicketOperatorScope;
}

/** Common identity, version and audit data for an atomic termination. */
export interface TicketEndWrite extends Pick<TerminationContext, "audit" | "completion">
{
    /** Original Ticket identifier. */
    readonly ticketId: string;
    /** Original Ticket owner. */
    readonly consumerId: string;
    /** Ticket version to match under the write lock. */
    readonly version: number;
    /** Time of the transition in milliseconds. */
    readonly now: number;
}

/** Cancellation before an allocation exists. */
export interface QueuedTicketEnd extends TicketEndWrite
{
    /** Fixed terminal reason. */
    readonly reason: TerminalReason;
}

/** Termination of a Ticket with resources to be reclaimed. */
export interface AllocatedTicketEnd extends TicketEndWrite, Pick<TerminationContext, "expectedGeneration">
{
    /** Current Ticket phase to match under the write lock. */
    readonly phase: TicketPhase;
    /** Current allocation generation. */
    readonly generation: number;
    /** Retention selection from the validated command, interpreted by the return workflow. */
    readonly retention?: unknown;
    /** Separate request to preserve the original execution state. */
    readonly retainExecution?: boolean;
    /** Terminal reason selected by the Ticket from the observed facts. */
    readonly reason: TerminalReason;
    /** First-use state to compare under the write lock when it influenced the reason. */
    readonly expectedFirstUse?: boolean;
    /** Stable identifier for the new cleanup intent. */
    readonly operationId: string;
}

/** Direct termination of a Ticket that has no allocation. */
export interface QueuedTicketTerminationIntent
{
    /** The Ticket closes within the original transaction. */
    readonly kind: "queued";
    /** Versioned close to commit with the caller's effects. */
    readonly write: QueuedTicketEnd;
}

/** Termination of a Ticket whose allocation still needs to be returned. */
export interface AllocatedTicketTerminationIntent
{
    /** The Ticket begins return and schedules physical cleanup. */
    readonly kind: "allocated";
    /** Versioned cleanup intent to commit with the caller's effects. */
    readonly write: AllocatedTicketEnd;
}

/** A Ticket decision that can join a larger atomic write. */
export type TicketTerminationIntent = QueuedTicketTerminationIntent | AllocatedTicketTerminationIntent;

/** Persistence operations required by the Ticket termination use case. */
export interface TicketTerminationStore
{
    /**
     * Reads the current version owned by the caller.
     * @param ticketId - Original Ticket identifier.
     * @param consumerId - Owner scope.
     * @returns Current state when visible to the caller.
     */
    cancelTarget(ticketId: string, consumerId: string): Promise<TicketEndTarget | undefined>;

    /**
     * Reads a Ticket with the placement and original scope used to authorize operator revocation.
     * @param ticketId - Original Ticket identifier.
     * @returns Current state when the Ticket exists.
     */
    revokeTarget(ticketId: string): Promise<TicketRevocationTarget | undefined>;

    /**
     * Reads an active operator's scope for revocation.
     * @param operatorId - Authenticated operator.
     * @returns Active operator and granted scopes, if present.
     */
    revocationOperator(operatorId: string): Promise<TicketRevocationOperator | undefined>;

    /**
     * Releases a queued Ticket and commits its receipt and audit together.
     * @param input - Versioned transition and related effects.
     * @throws TicketWriteConflict when the observed state has already changed.
     */
    cancelQueued(input: QueuedTicketEnd): Promise<void>;

    /**
     * Fences the old allocation, enqueues recovery and records the receipt and audit atomically.
     * @param input - Allocation and Ticket fences plus the recovery intent.
     * @throws TicketWriteConflict when the observed state has already changed.
     */
    cancelAllocated(input: AllocatedTicketEnd): Promise<void>;
}
