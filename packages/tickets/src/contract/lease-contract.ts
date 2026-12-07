import {
    TicketEvidenceKind,
    type ITicketPolicy,
    type Ticket,
    type TicketPolicyContext,
} from "@differentiableai/foundation/tickets";
import {
    LeaseContractEvidenceKind,
    type LeaseContractEvidence,
} from "@hitchlet/contracts/ticket-return";

export { LeaseContractEvidenceKind, type LeaseContractEvidence } from "@hitchlet/contracts/ticket-return";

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

/** Holds the original queued contract and any later external intent or proof. */
export type HitchletLeaseContract = Ticket<LeaseContractScope, LeaseContractEvidence>;

/** Stable participant that issues Hitchlet resource contracts. */
export const leaseContractControllerParty: string = "hitchlet:controller";
/** Stable participant that reports verified evidence from resource execution. */
export const leaseContractExecutionParty: string = "hitchlet:verified-execution";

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
        return confirmation !== undefined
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
