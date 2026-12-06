import { createHash } from "node:crypto";
import type { TicketLifecycleEventSource } from "./events.js";
import { TicketLifecycleEvent } from "./events.js";
import type { TicketPhase } from "@hitchlet/ticket-policy";

/** Immutable due record returned by a durable Ticket store. */
export interface TicketDeadline
{
    /** Original durable Ticket identifier. */
    readonly id: string;
    /** Current phase eligible for deadline handling. */
    readonly phase: Extract<TicketPhase, "queued" | "reserved" | "provisioning" | "ready">;
    /** Current Ticket version used by the storage compare-and-set. */
    readonly version: number;
    /** Claim confirmation time, or null while the Ticket awaits its owner. */
    readonly claimedAtMs: number | null;
}

/** Original termination command and optional fences required by cleanup recovery. */
export interface TicketTermination
{
    /** Original durable Ticket identifier. */
    readonly id: string;
    /** Durable phase observed by the caller. */
    readonly phase: string;
    /** Ticket version observed by the caller. */
    readonly version: number;
    /** Business reason selected for the termination. */
    readonly reason: string;
    /** Identifier for the original cleanup intent. */
    readonly cleanupId: string;
    /** Stable hash bound to the original termination request. */
    readonly requestHash: string;
    /** Unix timestamp used for deadline and event records. */
    readonly now: number;
    /** Optional allocation control version fence. */
    readonly expectedControlVersion?: number;
    /** Optional controller execution epoch fence. */
    readonly expectedEpoch?: number;
    /** Optional operator-readable termination detail. */
    readonly detail?: string;
    /** Optional completed audit operation identifier. */
    readonly auditOperationId?: string;
    /** Optional audit operation owner token. */
    readonly auditToken?: string;
    /** Optional audit operation version fence. */
    readonly auditOperationVersion?: number;
}

/** Durable operations required to release due Tickets or open their cleanup intent. */
export interface TicketDeadlineStore
{
    /**
     * Lists due Tickets in deterministic order.
     * @param now - Current Unix time in milliseconds.
     * @returns Due records eligible for compare-and-set handling.
     */
    expiredTickets(now: number): Promise<readonly TicketDeadline[]>;

    /**
     * Atomically releases a queued Ticket whose deadline elapsed.
     * @param id - Original Ticket identifier.
     * @param version - Version observed by the due scan.
     * @param now - Current Unix time in milliseconds.
     * @param reason - Stable terminal reason.
     */
    releaseExpiredQueued(id: string, version: number, now: number, reason: string): Promise<void>;

    /**
     * Atomically opens the original cleanup intent for an allocated Ticket.
     * @param input - Termination command with operation fences.
     */
    terminateExpired(input: TicketTermination): Promise<void>;
}

/**
 * Classifies a storage error as a normal concurrent lifecycle update.
 * @param error - Error returned by the durable adapter.
 * @returns Whether another transaction already won the state transition.
 */
export type TicketDeadlineConflict = (error: unknown) => boolean;

/** Resolves Ticket deadlines and records termination intents through an explicit store. */
export class TicketDeadlineService
{
    /**
     * Connects deadline rules to their durable store and process-local wakeup.
     * @param store - Atomic operations for expired Ticket records.
     * @param now - Clock returning Unix milliseconds.
     * @param id - Generator for the original cleanup operation identifier.
     * @param events - Optional notifier for the cleanup lane.
     * @param isConcurrentUpdate - Identifies expected lost compare-and-set races.
     */
    public constructor(
        private readonly store: TicketDeadlineStore,
        private readonly now: () => number,
        private readonly id: () => string,
        private readonly events: TicketLifecycleEventSource | undefined,
        private readonly isConcurrentUpdate: TicketDeadlineConflict,
    )
    {
    }

    /**
     * Ends an allocated Ticket and journals cleanup atomically, including resource loss.
     * @param input - Original Ticket and any operation fences from the resource audit.
     */
    public async terminateAllocated(input: TicketTermination): Promise<void>
    {
        await this.store.terminateExpired(input);
        this.events?.publish(TicketLifecycleEvent.Closing, input.id);
    }

    /**
     * Resolves due Tickets from committed deadlines.
     * @returns Number of Tickets this pass ended.
     */
    public async expireDue(): Promise<number>
    {
        const now: number = this.now();
        const rows: readonly TicketDeadline[] = await this.store.expiredTickets(now);
        let expired: number = 0;
        for (const row of rows)
        {
            const reason: string = this.reasonFor(row);
            if (row.phase === "queued")
            {
                try
                {
                    await this.store.releaseExpiredQueued(row.id, row.version, now, reason);
                    expired++;
                }
                catch (error: unknown)
                {
                    if (!this.isConcurrentUpdate(error))
                    {
                        throw error;
                    }
                    // A concurrent lifecycle write wins; the next scan sees its durable state.
                }
                continue;
            }
            try
            {
                await this.terminateAllocated({
                    id: row.id,
                    phase: row.phase,
                    version: row.version,
                    reason,
                    cleanupId: this.id(),
                    requestHash: createHash("sha256").update(row.id + ":" + reason).digest("hex"),
                    now,
                });
                expired++;
            }
            catch (error: unknown)
            {
                if (!this.isConcurrentUpdate(error))
                {
                    throw error;
                }
                // A concurrent termination wins; the next scan observes its durable intent.
            }
        }
        return expired;
    }

    /**
     * Selects the terminal reason from the due Ticket phase and claim evidence.
     * @param row - Durable Ticket record returned by the due scan.
     * @returns Stable reason persisted with the release or cleanup operation.
     */
    private reasonFor(row: TicketDeadline): string
    {
        if (row.phase === "queued")
        {
            return "queue_timeout";
        }
        if (row.phase === "ready" && row.claimedAtMs === null)
        {
            return "unclaimed_timeout";
        }
        return row.phase === "ready" ? "lease_expired" : "provision_timeout";
    }
}
