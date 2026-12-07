import type { TicketCommand } from "@differentiableai/foundation/tickets";
import type {
    LeaseContractEvidence,
    TicketReturnCandidate,
    TicketReturnEvidenceSource,
    TicketReturnLedger,
} from "@hitchlet/contracts/ticket-return";
import {
    HitchletTicket,
    leaseContractControllerParty,
    leaseContractExecutionParty,
    type HitchletLeaseContract,
    type LeaseContractScope,
} from "../contract/index.js";

/** Command for a committed Hitchlet Ticket, validated by Foundation. */
type TicketReturnCommand = TicketCommand<LeaseContractScope, LeaseContractEvidence>;

/** Reconciles durable Ticket recalls and settles them with verified cleanup evidence. */
export class FoundationTicketReturnReconciler
{
    /**
     * Uses the contract ledger and the verified physical return facts.
     * @param ledger - Read and command ports for the original Ticket.
     * @param evidence - Ordered terminations and available cleanup evidence.
     */
    public constructor(
        private readonly ledger: TicketReturnLedger<HitchletLeaseContract, TicketReturnCommand>,
        private readonly evidence: TicketReturnEvidenceSource,
    )
    {
    }

    /**
     * Recovers each contract from durable facts and retains failures in scan order.
     * @returns Number of contracts examined.
     * @throws The original failure or an aggregate of failures after the scan.
     */
    public async reconcileTerminations(): Promise<number>
    {
        const facts: readonly TicketReturnCandidate[] = await this.evidence.pendingReturns();
        const failures: unknown[] = [];
        for (const fact of facts)
        {
            try
            {
                await this.reconcileTermination(fact);
            }
            catch (error: unknown)
            {
                failures.push(error);
            }
        }
        if (failures.length === 1)
        {
            throw failures[0];
        }
        if (failures.length > 1)
        {
            throw new AggregateError(failures, "Foundation Ticket termination reconciliation failed");
        }
        return facts.length;
    }

    /**
     * Records recall, reloads the committed Ticket before the next command, and settles after verified cleanup.
     * @param fact - Termination and, when available, the matching verified cleanup operation.
     */
    private async reconcileTermination(fact: TicketReturnCandidate): Promise<void>
    {
        let ticket: HitchletTicket | undefined = await this.loadTicket(fact.ticketId);
        const recall: TicketReturnCommand | undefined =
            ticket?.recall(`recall:${fact.ticketId}`, leaseContractControllerParty, fact.reason);
        if (recall !== undefined)
        {
            await this.ledger.execute(recall);
            ticket = await this.loadTicket(fact.ticketId);
        }
        const evidence: LeaseContractEvidence | null = fact.evidence;
        if (ticket === undefined || evidence === null)
        {
            return;
        }
        const confirmation: TicketReturnCommand | undefined =
            ticket.confirmReturn(`cleanup:${evidence.operationId}`, leaseContractExecutionParty, evidence);
        if (confirmation !== undefined)
        {
            await this.ledger.execute(confirmation);
            ticket = await this.loadTicket(fact.ticketId);
        }
        const settlement: TicketReturnCommand | undefined =
            ticket?.settleReturn(`settle:${evidence.operationId}`, leaseContractControllerParty, evidence);
        if (settlement !== undefined)
        {
            await this.ledger.execute(settlement);
        }
    }

    /**
     * Rehydrates the domain object from the latest committed Ticket.
     * @param ticketId - Original Ticket identifier.
     * @returns Ticket behavior at the committed revision, when a contract exists.
     */
    private async loadTicket(ticketId: string): Promise<HitchletTicket | undefined>
    {
        const snapshot: HitchletLeaseContract | undefined = await this.ledger.read(ticketId);
        return snapshot === undefined ? undefined : new HitchletTicket(snapshot);
    }
}
