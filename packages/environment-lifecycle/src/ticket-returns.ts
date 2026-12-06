import { createHash } from "node:crypto";

/** A confirmed resource loss tied to the still-current native audit. */
export interface LostAllocation
{
    /** Original Ticket identifier. */
    readonly id: string;
    /** Version of the Ticket covered by the audit. */
    readonly version: number;
    /** Verified loss detail. */
    readonly detail: string;
    /** Allocation control version covered by the audit. */
    readonly expectedControlVersion: number;
    /** Controller epoch that owns the audit. */
    readonly expectedEpoch: number;
    /** Original audit operation. */
    readonly auditOperationId: string;
    /** Current audit operation token. */
    readonly auditToken: string;
    /** Current audit operation version. */
    readonly auditOperationVersion: number;
}

/** Termination command to write with the cleanup intent. */
export interface LostAllocationTermination extends LostAllocation
{
    /** Ticket phase that must still match at commit. */
    readonly phase: "ready";
    /** Stable internal terminal reason. */
    readonly reason: "resource_lost";
    /** Identifier for the durable cleanup operation. */
    readonly cleanupId: string;
    /** Hash tying the notice to the original evidence. */
    readonly requestHash: string;
    /** Timestamp in epoch milliseconds. */
    readonly now: number;
}

/** Durable Ticket actions used by allocation-loss and return reconciliation. */
export interface ReturnReconciliationPort
{
    /**
     * Records termination and its cleanup intent from a verified loss.
     * @param input - Original Ticket and native audit ownership.
     */
    terminateAllocated(input: LostAllocationTermination): Promise<void>;

    /**
     * Applies eligible Ticket deadlines.
     * @returns How many Tickets ended during this scan.
     */
    expireDue(): Promise<number>;

    /**
     * Reconciles Foundation recalls with verified resource cleanup.
     * @returns How many contract terminations were reconciled.
     */
    reconcileTerminations(): Promise<number>;
}

/** Reconciles the contract side of tenant termination. */
export class TicketReturns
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
     * Records an allocated Ticket's termination following a native observation.
     * @param input - Original Ticket and the observation's execution fence.
     */
    public reportResourceLost(input: LostAllocation): Promise<void>
    {
        const reason: "resource_lost" = "resource_lost";
        const requestHash: string = createHash("sha256")
            .update(
                `${input.id}:${reason}:${input.detail}:${input.expectedControlVersion}`,
            )
            .digest("hex");
        return this.port.terminateAllocated({
            ...input,
            phase: "ready",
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
     */
    public async reconcile(): Promise<number>
    {
        const expired: number = await this.expireDue();
        await this.port.reconcileTerminations();
        return expired;
    }
}
