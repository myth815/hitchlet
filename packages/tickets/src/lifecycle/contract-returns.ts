import { createHash, randomUUID } from "node:crypto";
import { TicketError, TicketErrorCode, type TicketCommand } from "@differentiableai/foundation/tickets";
import type {
    LeaseContractEvidence,
    TicketBranchClosure,
    TicketBranchReturnStore,
    TicketReturnCandidate,
    TicketReturnEvidenceSource,
    TicketReturnLedger,
} from "@hitchlet/contracts/ticket-return";
import {
    HitchletTicket,
    leaseContractExecutionParty,
    type HitchletLeaseContract,
    type LeaseContractScope,
} from "../contract/index.js";
import { TicketLifecycle } from "./ticket-lifecycle.js";
import type { TicketTerminationTransition } from "@hitchlet/contracts/ticket-lifecycle";

/** Command for a committed Hitchlet Ticket, validated by Foundation. */
type TicketReturnCommand = TicketCommand<LeaseContractScope, LeaseContractEvidence>;

/** Reconciles durable Ticket recalls and settles them with verified cleanup evidence. */
export class FoundationTicketReturnReconciler
{
    /**
     * Uses the contract ledger and the verified physical return facts.
     * @param ledger - Read and command ports for the original Ticket.
     * @param evidence - Ordered terminations and available cleanup evidence.
     * @param branches - Optional delegated authority and operational termination port.
     * @param now - Controller clock used for authority expiry and lifecycle events.
     * @param id - Identifier generator for the original cleanup operation.
     */
    public constructor(
        private readonly ledger: TicketReturnLedger<HitchletLeaseContract, TicketReturnCommand>,
        private readonly evidence: TicketReturnEvidenceSource,
        private readonly branches?: TicketBranchReturnStore,
        private readonly now: () => number = Date.now,
        private readonly id: () => string = randomUUID,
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
        const failures: unknown[] = [];
        await this.reconcileBranches(failures);
        let facts: readonly TicketReturnCandidate[] = [];
        try
        {
            facts = await this.evidence.pendingReturns();
        }
        catch (error: unknown)
        {
            failures.push(error);
        }
        for (const fact of facts)
        {
            try
            {
                await this.reconcileTermination(fact);
            }
            catch (error: unknown)
            {
                // Other commands in this root ledger may commit first; reload on the next pass.
                if (!(error instanceof TicketError && error.code === TicketErrorCode.RevisionConflict))
                {
                    failures.push(error);
                }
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
     * Ends operational Tickets even when Foundation already withdrew an unallocated offer.
     * @param failures - Errors accumulated while independently advancing eligible Tickets.
     */
    private async reconcileBranches(failures: unknown[]): Promise<void>
    {
        const branches: TicketBranchReturnStore | undefined = this.branches;
        if (!branches)
        {
            return;
        }
        const now: number = this.now();
        let candidates: readonly TicketBranchClosure[];
        try
        {
            candidates = await branches.pendingBranchReturns(now);
        }
        catch (error: unknown)
        {
            failures.push(error);
            return;
        }
        for (const candidate of candidates)
        {
            try
            {
                const transition: TicketTerminationTransition = new TicketLifecycle(candidate).end(
                    candidate.cause === "delegation_expired" ? "lease_expired" : "admin_revoke",
                );
                await branches.terminateBranchTicket({
                    transition,
                    cause: candidate.cause,
                    now,
                    cleanupId: this.id(),
                    requestHash: createHash("sha256").update(`${candidate.ticketId}:${candidate.cause}`).digest("hex"),
                });
            }
            catch (error: unknown)
            {
                failures.push(error);
            }
        }
    }

    /**
     * Records recall, reloads the committed Ticket before the next command, and settles after verified cleanup.
     * @param fact - Termination and, when available, the matching verified cleanup operation.
     */
    private async reconcileTermination(fact: TicketReturnCandidate): Promise<void>
    {
        let ticket: HitchletTicket | undefined = await this.loadTicket(fact.ticketId);
        const recall: TicketReturnCommand | undefined =
            ticket?.recallByIssuer(`recall:${fact.ticketId}`, fact.reason);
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
            ticket?.settleReturnByIssuer(`settle:${evidence.operationId}`, evidence);
        if (settlement !== undefined)
        {
            try
            {
                await this.ledger.execute(settlement);
            }
            catch (error: unknown)
            {
                if (!(error instanceof TicketError && error.code === TicketErrorCode.ChildrenOutstanding))
                {
                    throw error;
                }
            }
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
