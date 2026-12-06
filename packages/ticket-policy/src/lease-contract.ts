import {
    TicketEvidenceKind,
    type ITicketPolicy,
    type Ticket,
    type TicketPolicyContext,
} from "@differentiableai/foundation/tickets";

/** The resource envelope granted by one ordinary Hitchlet Ticket. */
export interface LeaseContractScope
{
    /** Original Hitchlet Ticket that controls access to the environment. */
    readonly ticketId: string;
    /** Frozen CPU request in millicores. */
    readonly cpuMillis: number;
    /** Frozen memory request in MiB. */
    readonly memoryMiB: number;
    /** Frozen scratch request in MiB. */
    readonly scratchMiB: number;
}

/** Local durable records that can be referenced in the contract ledger. */
export enum LeaseContractEvidenceKind
{
    /** The exact allocation and provision operation being enqueued. */
    Provision = "provision",
    /** The exact verified cleanup operation completing a return. */
    Cleanup = "cleanup",
}

/** Non-secret references to the resource action and its frozen generation. */
export interface LeaseContractEvidence
{
    /** Kind of physical action recorded in Hitchlet. */
    readonly kind: LeaseContractEvidenceKind;
    /** Original Hitchlet Ticket. */
    readonly ticketId: string;
    /** Authoritative physical allocation. */
    readonly allocationId: string;
    /** Original lease of the allocation. */
    readonly leaseId: string;
    /** Allocation generation observed by the operation. */
    readonly generation: number;
    /** Allocation control version expected by the operation. */
    readonly controlVersion: number;
    /** Original provision or cleanup operation. */
    readonly operationId: string;
}

/** Holds the original queued contract and any later external intent or proof. */
export type HitchletLeaseContract = Ticket<LeaseContractScope, LeaseContractEvidence>;

/** Stable participant that issues Hitchlet resource contracts. */
export const leaseContractControllerParty: string = "hitchlet:controller";
/** Stable participant that reports verified evidence from resource execution. */
export const leaseContractExecutionParty: string = "hitchlet:verified-execution";

/**
 * Maps a stable Hitchlet consumer to a contract participant.
 * @param consumerId - The authorized consumer ID, independent of its credential.
 * @returns The corresponding Foundation participant.
 */
export function leaseContractConsumerParty(consumerId: string): string
{
    return `consumer:${consumerId}`;
}

/**
 * Compares the persistent allocation identity of two operation references.
 * @param left - First operation reference.
 * @param right - Second operation reference.
 * @returns Whether both references belong to the same allocation and lease.
 */
function sameAllocation(left: LeaseContractEvidence, right: LeaseContractEvidence): boolean
{
    return left.ticketId === right.ticketId && left.allocationId === right.allocationId
        && left.leaseId === right.leaseId && left.generation === right.generation;
}

/**
 * Checks that the Controller is vouching for a physical intent or cleanup fact.
 * @param ticket - Target contract in the current ledger revision.
 * @param kind - Purpose that Foundation is verifying.
 * @param evidence - References read from or committed with the physical allocation.
 * @param context - Authenticated participant and current contract relations.
 * @returns Whether this fact is sufficient for the requested transition.
 */
function validateEvidence(
    ticket: HitchletLeaseContract,
    kind: TicketEvidenceKind,
    evidence: LeaseContractEvidence,
    context: TicketPolicyContext<LeaseContractScope, LeaseContractEvidence>,
): boolean
{
    if (kind === TicketEvidenceKind.FulfillmentStarted)
    {
        return context.actorId === leaseContractExecutionParty && evidence.kind === LeaseContractEvidenceKind.Provision
            && evidence.ticketId === ticket.terms.scope.ticketId;
    }
    if (kind === TicketEvidenceKind.RecallConfirmed)
    {
        const provision: LeaseContractEvidence | undefined = ticket.fulfillment?.evidence;
        return context.actorId === leaseContractExecutionParty && evidence.kind === LeaseContractEvidenceKind.Cleanup
            && provision !== undefined && sameAllocation(provision, evidence)
            && evidence.controlVersion > provision.controlVersion;
    }
    if (kind === TicketEvidenceKind.ReturnAccepted)
    {
        const confirmation: LeaseContractEvidence | undefined = ticket.recall?.confirmation?.evidence;
        return context.actorId === ticket.issuerId && confirmation !== undefined
            && sameAllocation(confirmation, evidence) && confirmation.operationId === evidence.operationId
            && confirmation.controlVersion === evidence.controlVersion && confirmation.kind === evidence.kind;
    }
    return false;
}

/** Evidence rules for ordinary Hitchlet resource contracts, independent of their storage. */
export const leaseContractPolicy: Readonly<ITicketPolicy<LeaseContractScope, LeaseContractEvidence>> = Object.freeze({
    /**
     * Allows only Controller-verified resource operations to report external facts.
     * @param _ticket - Target contract.
     * @param _kind - Resource fact being reported.
     * @param actorId - Resolved participant for the report.
     * @returns Whether this participant is the resource proof reporter.
     */
    canReport(_ticket: HitchletLeaseContract, _kind: TicketEvidenceKind, actorId: string): boolean
    {
        return actorId === leaseContractExecutionParty;
    },
    /**
     * Ordinary allocations use the existing reservation and access path.
     * @returns Whether this entry point can grant a subordinate allocation.
     */
    canDelegate(): boolean
    {
        return false;
    },
    validateEvidence,
});
