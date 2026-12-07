/** Integrity evidence persisted during a controller restore. */
export interface RestoredAllocationIntegrity
{
    /** Time at which the persisted integrity observation was made. */
    readonly observedAtMs: number;
    /** Integrity result from the allocation reconciler. */
    readonly state: string;
}

/** Database facts required to decide whether one restored allocation is safe to admit. */
export interface RestoredAllocationFacts
{
    /** Allocation identifier. */
    readonly id: string;
    /** Whether the allocation belongs to a tenant Ticket. */
    readonly purpose: string;
    /** Node hosting the allocation. */
    readonly nodeId: string;
    /** Persisted observation state. */
    readonly observedState: string;
    /** Persisted Ticket phase, when the allocation has a Ticket. */
    readonly phase: string | null;
    /** Persisted Lease state, when the allocation has a Lease. */
    readonly leaseState: string | null;
    /** Lease expiry time, when the allocation has a Lease. */
    readonly expiresAtMs: number | null;
    /** Reconciler integrity evidence, when available. */
    readonly integrity: RestoredAllocationIntegrity | null;
    /** Controller epoch used by the integrity observation. */
    readonly controllerEpoch: number | null;
    /** Node admission state. */
    readonly admission: string;
    /** Current allocation control version. */
    readonly controlVersion: number;
    /** Provision operation control version, when one exists. */
    readonly operationControlVersion: number | null;
}

/** Restore facts used to recognize an explicitly isolated internal validation allocation. */
export interface RecoveryIsolationFacts
{
    /** Allocation identifiers saved when the ledger was restored. */
    readonly restoredAllocationIds: readonly string[];
    /** Node identifiers whose Runtime profiles were restored and reauthenticated. */
    readonly restoredRuntimeNodeIds: readonly string[];
}

/** Current admission fact for a Node retaining an unknown restored resource. */
export interface QuarantinedNodeFacts
{
    /** Node identifier. */
    readonly nodeId: string;
    /** Current admission state, or null when the Node no longer exists. */
    readonly admission: string | null;
}

/** Approval of one restored allocation against its current evidence. */
export interface RestoredAllocationApproval
{
    /** First instant the approval is stale, or null for version-fenced isolation. */
    readonly validBeforeMs: number | null;
}

/** Owns the eligibility rules for approving restored allocation state. */
export class RecoveryApprovalPolicy
{
    /** Maximum age of integrity evidence accepted during restore approval. */
    private readonly integrityFreshnessMs: number = 60_000;

    /**
     * Determines whether one restored allocation has sufficient fresh integrity or quarantine evidence.
     * @param allocation - Persisted allocation and integrity facts.
     * @param input - Restore time, current time, current controller epoch, and isolation evidence.
     * @returns The approval and exclusive deadline, when the allocation can remain accounted for.
     */
    public approveAllocation(
        allocation: RestoredAllocationFacts,
        input: {
            /** Time at which this ledger was restored. */
            readonly restoredAtMs: number;
            /** Current controller time. */
            readonly now: number;
            /** Current installation epoch. */
            readonly controllerEpoch: number | undefined;
            /** Explicit internal validation isolation facts. */
            readonly isolation: RecoveryIsolationFacts;
        },
    ): RestoredAllocationApproval | undefined
    {
        const internalIsolated: boolean = allocation.purpose !== "tenant" &&
            input.isolation.restoredAllocationIds.includes(allocation.id) &&
            input.isolation.restoredRuntimeNodeIds.includes(allocation.nodeId) &&
            allocation.observedState === "unknown" &&
            allocation.admission === "disabled";
        if (internalIsolated)
        {
            return { validBeforeMs: null };
        }
        const integrity: RestoredAllocationIntegrity | null = allocation.integrity;
        if (
            integrity === null ||
            !Number.isSafeInteger(integrity.observedAtMs) ||
            integrity.observedAtMs < input.restoredAtMs ||
            integrity.observedAtMs > input.now ||
            allocation.controllerEpoch !== input.controllerEpoch ||
            allocation.operationControlVersion !== allocation.controlVersion
        )
        {
            return undefined;
        }
        const validBeforeMs: number = integrity.observedAtMs + this.integrityFreshnessMs + 1;
        if (input.now >= validBeforeMs)
        {
            return undefined;
        }
        if (
            integrity.state === "healthy" &&
            allocation.observedState === "running" &&
            allocation.phase === "ready" &&
            allocation.leaseState === "active" &&
            allocation.expiresAtMs !== null &&
            allocation.expiresAtMs > input.now
        )
        {
            return { validBeforeMs: Math.min(validBeforeMs, allocation.expiresAtMs) };
        }
        if (integrity.state === "unknown" && allocation.observedState === "unknown" && allocation.admission === "disabled")
        {
            return { validBeforeMs };
        }
        return undefined;
    }

    /**
     * Determines whether every Node associated with unknown restored resources remains disabled.
     * @param facts - Node identifier and current admission state facts.
     * @returns Whether all quarantined resources remain on disabled Nodes.
     */
    public keepsQuarantinedNodesDisabled(
        facts: readonly QuarantinedNodeFacts[],
    ): boolean
    {
        for (const fact of facts)
        {
            if (fact.admission !== "disabled")
            {
                return false;
            }
        }
        return true;
    }
}
