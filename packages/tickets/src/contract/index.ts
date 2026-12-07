import {
    prepareTicketCommand,
    TicketCommandKind,
    TicketStatus,
    type OfferTicketCommand,
    type TicketCommand,
} from "@differentiableai/foundation/tickets";
import {
    leaseContractControllerParty,
    type HitchletLeaseContract,
    type LeaseContractEvidence,
    type LeaseContractScope,
} from "./lease-contract.js";

export {
    leaseContractControllerParty,
    leaseContractExecutionParty,
    leaseContractPolicy,
    leaseContractScopeFor,
    LeaseContractEvidenceKind,
    type HitchletLeaseContract,
    type LeaseContractEvidence,
    type LeaseContractPlacement,
    type LeaseContractScope,
} from "./lease-contract.js";
/** Command for one Hitchlet contract, evaluated by the Foundation ledger. */
type LeaseContractCommand = TicketCommand<LeaseContractScope, LeaseContractEvidence>;

/** Optional terms supplied by the platform when issuing a root Ticket. */
export interface LeaseContractIssueOptions
{
    /** Whether the holder may allocate contained child grants. */
    readonly canDelegate?: boolean;
    /** Upper bound on the contract, in Unix milliseconds. */
    readonly expiresAt?: number | null;
}

/** Bounded terms for a child signed by the directly upstream holder. */
export interface LeaseContractDelegationOptions
{
    /** Last permitted instant of this delegation, in Unix milliseconds. */
    readonly expiresAt: number;
    /** Whether the recipient may sign further contained child grants. */
    readonly canDelegate?: boolean;
}

/** Identity of an authenticated command against one committed Ticket revision. */
interface TicketCommandTarget
{
    /** Stable identity of the original operation. */
    readonly id: string;
    /** Authenticated participant making the request or reporting evidence. */
    readonly actorId: string;
    /** Stable identity of the target contract. */
    readonly ticketId: string;
    /** Foundation revision from which this command was prepared. */
    readonly expectedRevision: number;
}

/**
 * Represents a single Hitchlet Ticket at one committed Foundation revision.
 * @remarks An omitted command only means there is no next action of that kind in this snapshot. Foundation authorizes and commits each command.
 * Replay the original prepared command or look up its receipt. Load a new revision to prepare a new action.
 */
export class HitchletTicket
{
    /** Contract facts held independently of the caller's copy of the snapshot. */
    private readonly contract: HitchletLeaseContract;

    /**
     * Restores the behavior of a Ticket from Foundation's committed snapshot.
     * @param contract - The snapshot of this one contract as validated by Foundation.
     */
    public constructor(contract: HitchletLeaseContract)
    {
        this.contract = structuredClone(contract);
    }

    /**
     * Prepares the offer of a new root Ticket.
     * @param commandId - Stable identity of the original offer.
     * @param scope - Terms approved by the caller before a Ticket exists.
     * @param consumerId - Stable identity of the intended recipient.
     * @param options - Explicit delegation authorization and optional contract deadline.
     * @returns The root offer to commit with the caller's acceptance receipt.
     */
    public static offer(
        commandId: string,
        scope: LeaseContractScope,
        consumerId: string,
        options: LeaseContractIssueOptions = {},
    ): OfferTicketCommand<LeaseContractScope>
    {
        return HitchletTicket.prepare({
            id: commandId,
            kind: TicketCommandKind.Offer,
            ticketId: scope.ticketId,
            actorId: leaseContractControllerParty,
            fulfillerId: HitchletTicket.consumerParty(consumerId),
            parent: null,
            terms: { scope, expiresAt: options.expiresAt ?? null, canDelegate: options.canDelegate ?? false },
        });
    }

    /**
     * Prepares a child offer in this Ticket's own Foundation ledger.
     * @param commandId - Stable identity of the original delegation.
     * @param scope - Admitted resource envelope and placement for the child.
     * @param issuerConsumerId - Authenticated holder of this parent Ticket.
     * @param recipientConsumerId - Intended recipient of the child environment.
     * @param options - Absolute expiry and whether the recipient can delegate further.
     * @returns A child offer tied to the exact observed parent revision.
     * @remarks Foundation validates the holder, deadline and sibling budget against its current ledger.
     */
    public offerChild(
        commandId: string,
        scope: LeaseContractScope,
        issuerConsumerId: string,
        recipientConsumerId: string,
        options: LeaseContractDelegationOptions,
    ): OfferTicketCommand<LeaseContractScope>
    {
        return HitchletTicket.prepare({
            id: commandId,
            kind: TicketCommandKind.Offer,
            ticketId: scope.ticketId,
            actorId: HitchletTicket.consumerParty(issuerConsumerId),
            fulfillerId: HitchletTicket.consumerParty(recipientConsumerId),
            parent: { id: this.contract.id, expectedRevision: this.contract.revision },
            terms: { scope, expiresAt: options.expiresAt, canDelegate: options.canDelegate ?? false },
        });
    }

    /**
     * Registers the evidence that fulfillment is being undertaken.
     * @param commandId - Original identity of the fulfillment registration.
     * @param reporterId - Authenticated Foundation participant reporting the evidence.
     * @param evidence - Fulfillment evidence supplied by the reporter.
     * @returns A command tied to this Ticket and revision.
     */
    public beginFulfillment(commandId: string, reporterId: string, evidence: LeaseContractEvidence): LeaseContractCommand
    {
        return HitchletTicket.prepare({
            ...this.target(commandId, reporterId),
            kind: TicketCommandKind.BeginFulfillment,
            evidence,
        });
    }

    /**
     * Prepares first acceptance by the authenticated recipient.
     * @param commandId - Original identity of the acceptance.
     * @param consumerId - Stable identity of the authenticated caller.
     * @returns The acceptance to evaluate, or undefined once the Ticket no longer awaits acceptance.
     */
    public accept(commandId: string, consumerId: string): LeaseContractCommand | undefined
    {
        if (this.contract.status !== TicketStatus.Offered)
        {
            return undefined;
        }
        return HitchletTicket.prepare({
            ...this.target(commandId, HitchletTicket.consumerParty(consumerId)),
            kind: TicketCommandKind.Accept,
        });
    }

    /**
     * Prepares a caller's request to recall this Ticket.
     * @param commandId - Original identity of the recall.
     * @param actorId - Authenticated Foundation participant requesting the recall.
     * @param reason - Reason supplied for recalling the contract.
     * @returns The recall command, or undefined when an existing recall or settlement already governs the Ticket.
     */
    public recall(commandId: string, actorId: string, reason: string): LeaseContractCommand | undefined
    {
        if (this.contract.status === TicketStatus.Recalling || this.contract.status === TicketStatus.Settled)
        {
            return undefined;
        }
        return HitchletTicket.prepare({
            ...this.target(commandId, actorId),
            kind: TicketCommandKind.Recall,
            reason,
        });
    }

    /**
     * Prepares the automatic recall signed by this Ticket's own issuer.
     * @param commandId - Original identity of the recall.
     * @param reason - Durable termination reason from the platform.
     * @returns The recall command if no recall or settlement already governs the Ticket.
     */
    public recallByIssuer(commandId: string, reason: string): LeaseContractCommand | undefined
    {
        return this.recall(commandId, this.contract.issuerId, reason);
    }

    /**
     * Prepares confirmation against the Ticket's original open recall.
     * @param commandId - Original identity of the confirmation.
     * @param reporterId - Authenticated Foundation participant reporting the return.
     * @param evidence - Verified return evidence supplied by the caller.
     * @returns The confirmation, or undefined if no recall is awaiting evidence.
     */
    public confirmReturn(commandId: string, reporterId: string, evidence: LeaseContractEvidence): LeaseContractCommand | undefined
    {
        const recall: HitchletLeaseContract["recall"] = this.contract.recall;
        if (this.contract.status !== TicketStatus.Recalling || recall === null || recall.confirmation !== null)
        {
            return undefined;
        }
        return HitchletTicket.prepare({
            ...this.target(commandId, reporterId),
            kind: TicketCommandKind.ConfirmRecall,
            recallId: recall.commandId,
            evidence,
        });
    }

    /**
     * Prepares the issuer's settlement after a return confirmation was committed.
     * @param commandId - Stable identity of the settlement.
     * @param actorId - Authenticated Foundation participant requesting settlement.
     * @param evidence - Evidence to match against the committed confirmation.
     * @returns The settlement to evaluate, or undefined while confirmation is absent or after settlement.
     */
    public settleReturn(commandId: string, actorId: string, evidence: LeaseContractEvidence): LeaseContractCommand | undefined
    {
        if (this.contract.status !== TicketStatus.Recalling || this.contract.recall?.confirmation == null)
        {
            return undefined;
        }
        return HitchletTicket.prepare({
            ...this.target(commandId, actorId),
            kind: TicketCommandKind.Settle,
            evidence,
        });
    }

    /**
     * Prepares automatic settlement signed by this Ticket's own issuer.
     * @param commandId - Stable identity of the settlement.
     * @param evidence - Verified and already confirmed cleanup evidence.
     * @returns The settlement to evaluate when the Ticket is ready for it.
     */
    public settleReturnByIssuer(commandId: string, evidence: LeaseContractEvidence): LeaseContractCommand | undefined
    {
        return this.settleReturn(commandId, this.contract.issuerId, evidence);
    }

    /**
     * Captures and validates the input using Foundation's command preparation rules.
     * @param command - The specific command constructed for this Ticket.
     * @returns An independent command with the same shape and data.
     */
    private static prepare<Command extends LeaseContractCommand>(command: Command): Command
    {
        // Foundation returns the full union, but copies the given command without changing its kind.
        return prepareTicketCommand<LeaseContractScope, LeaseContractEvidence>(command) as Command;
    }

    /**
     * Maps the stable consumer identity to its Foundation participant ID.
     * @param consumerId - Original authenticated consumer identity, independent of credentials.
     * @returns The ID used by the contract ledger.
     */
    private static consumerParty(consumerId: string): string
    {
        return `consumer:${consumerId}`;
    }

    /**
     * Binds a command to the original identity and observed revision of this Ticket.
     * @param commandId - Stable command identity supplied by the caller.
     * @param actorId - Participant on whose behalf the command is prepared.
     * @returns The command's targeting fields.
     */
    private target(commandId: string, actorId: string): TicketCommandTarget
    {
        return {
            id: commandId,
            actorId,
            ticketId: this.contract.id,
            expectedRevision: this.contract.revision,
        };
    }
}
