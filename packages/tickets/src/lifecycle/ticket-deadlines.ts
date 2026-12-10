import { createHash } from "node:crypto";
import type { TicketTerminationTransition } from "@hitchlet/contracts/ticket-lifecycle";
import type { TicketLifecycleEventSource } from "./events.js";
import { TicketLifecycleEvent } from "./events.js";
import type { TicketPhase } from "../policy/lifecycle.js";
import { TicketLifecycle } from "./ticket-lifecycle.js";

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
    /** First-use fact evaluated by the expiry decision, when it affects the terminal reason. */
    readonly expectedFirstUse?: boolean;
    /** Whether the case must still satisfy its TTL predicate when committed. */
    readonly verifyDueDeadline?: true;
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
     * @returns Whether the termination committed.
     */
    terminateExpired(input: TicketTermination): Promise<boolean>;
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
     * @returns Whether the termination committed.
     */
    public async terminateAllocated(input: TicketTermination): Promise<boolean>
    {
        const committed: boolean = await this.store.terminateExpired(input);
        if (committed)
        {
            this.events?.publish(TicketLifecycleEvent.Closing, input.id);
        }
        return committed;
    }

    /**
     * Resolves due Tickets independently from committed deadlines.
     * @returns Number of Tickets this pass ended.
     * @throws The original failure or an aggregate of failures after the scan.
     */
    public async expireDue(): Promise<number>
    {
        const now: number = this.now();
        const rows: readonly TicketDeadline[] = await this.store.expiredTickets(now);
        let expired: number = 0;
        const failures: unknown[] = [];
        for (const row of rows)
        {
            try
            {
                const ending: TicketTerminationTransition = new TicketLifecycle({
                    ticketId: row.id, phase: row.phase, version: row.version, firstUseConfirmed: row.claimedAtMs !== null,
                }).expire();
                if (ending.to === "released")
                {
                    await this.store.releaseExpiredQueued(ending.ticketId, ending.expectedVersion, now, ending.reason);
                }
                else
                {
                    const committed: boolean = await this.terminateAllocated({
                        id: ending.ticketId,
                        phase: ending.from,
                        version: ending.expectedVersion,
                        reason: ending.reason,
                        cleanupId: this.id(),
                        requestHash: createHash("sha256").update(ending.ticketId + ":" + ending.reason).digest("hex"),
                        now,
                        verifyDueDeadline: true,
                        ...(ending.expectedFirstUse === undefined ? {} : { expectedFirstUse: ending.expectedFirstUse }),
                    });
                    if (!committed)
                    {
                        continue;
                    }
                }
                expired++;
            }
            catch (error: unknown)
            {
                if (!this.isConcurrentUpdate(error))
                {
                    failures.push(error);
                }
                // Expected compare-and-set races leave the winning state for the next scan.
            }
        }
        if (failures.length === 1)
        {
            throw failures[0];
        }
        if (failures.length > 1)
        {
            throw new AggregateError(failures, "Ticket expiry reconciliation failed");
        }
        return expired;
    }

}
