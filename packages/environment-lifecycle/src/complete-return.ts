/** Native absence and the operation fence needed to release capacity. */
export interface CleanupCompletion
{
    /** Final native cleanup evidence for all owned resources. */
    readonly cleanupEvidence: Readonly<Record<string, unknown>>;
    /** Original cleanup operation. */
    readonly operationId: string;
    /** Allocation whose resources were removed. */
    readonly allocationId: string;
    /** Original Ticket for tenant allocations. */
    readonly ticketId: string | null;
    /** Original qualification request for validation allocations. */
    readonly validationId?: string;
    /** Owner token for the claimed cleanup operation. */
    readonly token: string;
    /** Version of the claimed cleanup operation. */
    readonly operationVersion: number;
    /** Allocation control version covered by the evidence. */
    readonly controlVersion: number;
    /** Completion timestamp in epoch milliseconds. */
    readonly now: number;
}

/** Storage boundary for releasing a verified allocation. */
export interface ReturnStore
{
    /**
     * Checks for create effects whose outcomes are unresolved.
     * @param allocationId - Allocation being returned.
     * @returns Whether any create outcome still needs reconciliation.
     */
    unknownCreateEffects(allocationId: string): Promise<boolean>;

    /**
     * Atomically records absence and releases the associated allocation claim.
     * @param input - Original operation and final native evidence.
     * @remarks The write must recheck ownership, control version and unknown creates.
     */
    finishCleanup(input: CleanupCompletion): Promise<void>;
}

/**
 * Finalizes the return of a verified allocation.
 * @param store - Adapter holding the allocation and capacity transaction.
 * @param input - Cleanup evidence and the original cleanup operation's fence.
 * @param now - Controller clock sampled after the outstanding-create check.
 * @returns Whether cleanup was settled.
 * @remarks An unresolved create effect keeps the capacity claim occupied.
 */
export async function completeReturn(
    store: ReturnStore,
    input: Omit<CleanupCompletion, "now">,
    now: () => number,
): Promise<boolean>
{
    const handoff: Omit<CleanupCompletion, "now"> = { ...input };
    if (await store.unknownCreateEffects(handoff.allocationId))
    {
        return false;
    }
    await store.finishCleanup({ ...handoff, now: now() });
    return true;
}
