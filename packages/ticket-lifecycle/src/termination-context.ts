/** Safe reference to the reserved command whose completion is committed atomically with termination. */
export interface IdempotencyCompletionRef
{
    /** Authenticated principal that reserved the route-scoped key. */
    readonly consumerId: string;
    /** Scope in which the principal reserved the key. */
    readonly routeScope: string;
    /** Idempotency key within the scope. */
    readonly key: string;
    /** Hash of the original command content. */
    readonly requestHash: string;
    /** Original Ticket identifier. */
    readonly ticketId: string;
}

/** Administrative attribution committed with a revoked Ticket. */
export interface TicketTerminationAudit
{
    /** Actor who authorized the change. */
    readonly actorId: string;
    /** Request correlated with the decision. */
    readonly requestId: string;
    /** Safe reason supplied by the operator. */
    readonly reason: string;
}

/** Conditions and durable side effects for one Ticket termination decision. */
export interface TerminationContext
{
    /** Optional Ticket version that must still match. */
    readonly expectedTicketVersion?: number;
    /** Expected allocation generation, or null for a queued Ticket. */
    readonly expectedGeneration?: number | null;
    /** Administrative audit data supplied by the authorized command. */
    readonly audit?: TicketTerminationAudit;
    /** Receipt to commit with the state transition. */
    readonly completion?: IdempotencyCompletionRef;
}
