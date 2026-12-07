import { createHash } from "node:crypto";
import type { TicketTerminationTransition } from "@hitchlet/contracts/ticket-lifecycle";
import type { LostAllocation, ReturnReconciliationPort, TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import { TicketLifecycle } from "./ticket-lifecycle.js";

/** Records Ticket termination from verified resource loss and reconciles the resulting return. */
export class TicketReturns implements TicketReturnOperations
{
    /**
     * Connects Ticket expiry and contract recall to the same durable ledger.
     * @param port - Ticket termination, deadline and Foundation reconciliation operations.
     * @param now - Controller clock.
     * @param id - Cleanup operation identifier source.
     */
    public constructor(
        private readonly port: ReturnReconciliationPort,
        private readonly now: () => number,
        private readonly id: () => string,
    )
    {
    }

    /**
     * Prepares and commits an allocated Ticket's termination from a verified resource loss.
     * @param input - Original Ticket and the observation's execution fence.
     */
    public reportResourceLost(input: LostAllocation): Promise<void>
    {
        const evidence: LostAllocation = { ...input };
        const phase: "ready" = "ready";
        const reason: "resource_lost" = "resource_lost";
        const termination: TicketTerminationTransition = new TicketLifecycle({
            ticketId: evidence.id, phase, version: evidence.version,
        }).end(reason);
        const requestHash: string = createHash("sha256")
            .update(
                `${termination.ticketId}:${termination.reason}:${evidence.detail}:${evidence.expectedControlVersion}`,
            )
            .digest("hex");
        return this.port.terminateAllocated({
            ...evidence,
            id: termination.ticketId,
            version: termination.expectedVersion,
            phase,
            reason,
            cleanupId: this.id(),
            requestHash,
            now: this.now(),
        });
    }

    /**
     * Processes due Ticket deadlines.
     * @returns How many Tickets this pass ended.
     */
    public expireDue(): Promise<number>
    {
        return this.port.expireDue();
    }

    /**
     * Applies deadlines and reconciles contract recalls with physical evidence.
     * @returns How many Tickets this pass ended.
     * @throws The original failure or both failures in execution order after both stages run.
     */
    public async reconcile(): Promise<number>
    {
        let expired: number = 0;
        const failures: unknown[] = [];
        try
        {
            expired = await this.expireDue();
        }
        catch (error: unknown)
        {
            failures.push(error);
        }
        try
        {
            await this.port.reconcileTerminations();
        }
        catch (error: unknown)
        {
            failures.push(error);
        }
        if (failures.length === 1)
        {
            throw failures[0];
        }
        if (failures.length > 1)
        {
            throw new AggregateError(failures, "Ticket deadline and return reconciliation failed");
        }
        return expired;
    }
}
