import type {
    CleanupReceipt,
    Inspection,
    MissingParentCleanup,
    OwnedResource,
    ProvisionPlan,
} from "@hitchlet/execution-contract";

/** Durable facts about the original create intent needed before cleanup. */
export interface CleanupCreateFacts
{
    /** State of the original provision intent. */
    readonly state: "planned" | "unknown" | "running" | "succeeded" | "failed" | "cancelled";
    /** Number of provider attempts durably claimed for that intent. */
    readonly attemptCount: number;
    /** End of its current durable worker lease, when running. */
    readonly leaseExpiresAtMs: number;
    /** Whether a resolved immutable provision contract was persisted. */
    readonly hasResolvedContract: boolean;
}

/** Facts prepared by the persistence adapter from the durable resource journal. */
export interface CleanupRecoveryFacts
{
    /** Original create intent, or absence if the ledger is inconsistent. */
    readonly create: CleanupCreateFacts | undefined;
}

/** Typed provider and persistence effects used by cleanup recovery. */
export interface CleanupRecoveryEffects
{
    /**
     * Reads the current clock in epoch milliseconds.
     * @returns Current time in epoch milliseconds.
     */
    now(): number;
    /**
     * Builds the exact frozen create plan with cleanup authorization attached.
     * @returns The original provision plan.
     */
    createPlan(): Promise<ProvisionPlan>;
    /**
     * Builds the same plan with the merged owned resource set.
     * @param resources - Owned resources known to the cleanup journal.
     * @returns The cleanup plan bound to those resources.
     */
    cleanupPlan(resources: readonly OwnedResource[]): Promise<ProvisionPlan>;
    /**
     * Reads and translates the original provider resource journal.
     * @param plan - Original provision plan.
     * @returns Resources recorded for the original create intent.
     */
    journaledResources(plan: ProvisionPlan): Promise<readonly OwnedResource[]>;
    /**
     * Inspects the provider using the supplied frozen plan.
     * @param plan - Frozen plan to inspect.
     * @returns Current provider inventory evidence.
     */
    inspect(plan: ProvisionPlan): Promise<Inspection>;
    /**
     * Stops any incomplete native allocation before retrying inventory.
     * @param plan - Frozen plan for the allocation to stop.
     */
    revokeStop(plan: ProvisionPlan): Promise<void>;
    /**
     * Persists resources confirmed by a complete provider observation.
     * @param resources - Complete observed resource set.
     */
    recordObserved(resources: readonly OwnedResource[]): Promise<void>;
    /**
     * Checks whether an original create side effect remains unresolved.
     * @returns Whether a create effect is still unknown.
     */
    hasUnknownCreateEffects(): Promise<boolean>;
    /**
     * Destroys one owned resource and returns any provider receipt.
     * @param plan - Frozen cleanup plan.
     * @param resource - Owned resource to destroy.
     * @returns Provider cleanup receipt, when available.
     */
    destroy(plan: ProvisionPlan, resource: OwnedResource): Promise<CleanupReceipt | void>;
    /**
     * Checks and settles independent effects when a containing VM is natively absent.
     * @param plan - Original cleanup plan with its persisted resource journal.
     * @returns Native containment and independent cleanup evidence, when applicable.
     */
    reconcileMissingParent?(plan: ProvisionPlan): Promise<MissingParentCleanup | undefined>;
    /**
     * Persists the reason cleanup cannot safely finish.
     * @param reason - Optional reason cleanup was deferred.
     */
    defer(reason?: string): Promise<void>;
}

/** Cleanup evidence ready for the atomic environment return transaction. */
export type VerifiedCleanupEvidence = Readonly<{
    /** Time at which provider absence was verified. */
    verifiedAbsentAtMs: number;
    /** Present when no provider create request could have occurred. */
    noExternalCreate?: true;
    /** Complete provider inventory proving the allocation absent. */
    inventory?: Extract<
        Inspection,
        {
            /** Absent-inventory discriminator. */
            presence: "absent";
        }
    >["evidence"];
    /** Resources considered while completing cleanup. */
    resources?: readonly Readonly<Pick<OwnedResource, "id" | "kind" | "ownership">>[];
    /** Receipts returned by provider destruction operations. */
    destructionReceipts?: readonly CleanupReceipt[];
    /** The alternate native evidence that proves a contained allocation's absence. */
    containment?: Omit<MissingParentCleanup, "destructionReceipts">;
}>;

/** Result of reconciling the original create intent before returning an allocation. */
export type CleanupRecoveryResult =
    | {
        /** Cleanup proved that no allocation remains. */
        readonly state: "verified_absent";
        /** Evidence required by the atomic return transaction. */
        readonly evidence: VerifiedCleanupEvidence;
    }
    | {
        /** Cleanup remains pending until the unresolved condition is reconciled. */
        readonly state: "deferred";
    };

/**
 * Reconciles a cleanup intent against its original create journal and provider inventory.
 * @param facts - Durable facts about the original create intent.
 * @param effects - Provider and persistence operations for cleanup recovery.
 * @returns Verified absence evidence or a deferred result.
 * @remarks This use case owns cleanup ordering and recovery decisions; adapters own durable reads and writes.
 */
export async function recoverCleanup(
    facts: CleanupRecoveryFacts,
    effects: CleanupRecoveryEffects,
): Promise<CleanupRecoveryResult>
{
    const create: CleanupCreateFacts | undefined = facts.create;
    if (!create)
    {
        await effects.defer("missing_create_intent");
        return { state: "deferred" };
    }
    if (create.state === "running" && create.leaseExpiresAtMs > effects.now())
    {
        await effects.defer("create_worker_lease_active");
        return { state: "deferred" };
    }

    const noExternalCreate: boolean =
        (create.state === "cancelled" && create.attemptCount === 0) ||
        (!create.hasResolvedContract && create.state !== "succeeded");
    if (noExternalCreate)
    {
        return {
            state: "verified_absent",
            evidence: { verifiedAbsentAtMs: effects.now(), noExternalCreate: true },
        };
    }

    const basePlan: ProvisionPlan = await effects.createPlan();
    const journaledResources: readonly OwnedResource[] = await effects.journaledResources(basePlan);
    const createPlan: ProvisionPlan = await effects.cleanupPlan(journaledResources);
    if (effects.reconcileMissingParent && !(await effects.hasUnknownCreateEffects()))
    {
        const recovered: MissingParentCleanup | undefined = await effects.reconcileMissingParent(createPlan);
        if (recovered)
        {
            const { destructionReceipts, ...containment }: MissingParentCleanup = recovered;
            const { identity }: ProvisionPlan = createPlan;
            return {
                state: "verified_absent",
                evidence: {
                    verifiedAbsentAtMs: effects.now(),
                    containment,
                    inventory: {
                        completeness: "complete",
                        identity,
                        runtime: { runtimeIdentityId: identity.runtimeIdentityId, connectionRevisionId: identity.connectionRevisionId },
                    },
                    resources: journaledResources.map(({ id, kind, ownership }: OwnedResource) => ({ id, kind, ownership })),
                    destructionReceipts,
                },
            };
        }
    }
    let inspection: Inspection = await effects.inspect(createPlan);
    if (inspection.presence === "unknown" && inspection.reason === "runtime_identity_mismatch")
    {
        await effects.defer("create_runtime_unknown");
        return { state: "deferred" };
    }
    if (inspection.presence === "unknown")
    {
        await effects.revokeStop(createPlan);
        inspection = await effects.inspect(createPlan);
    }
    if (inspection.presence === "unknown")
    {
        await effects.defer("create_inventory_unknown");
        return { state: "deferred" };
    }
    if (inspection.presence === "present")
    {
        await effects.recordObserved(inspection.evidence.objects);
    }
    if (await effects.hasUnknownCreateEffects())
    {
        await effects.defer("create_effect_outcome_unknown");
        return { state: "deferred" };
    }

    const knownResources: OwnedResource[] = inspection.presence === "present"
        ? inspection.evidence.objects.filter((item: OwnedResource) => item.ownership === "owned")
        : [];
    for (const resource of journaledResources)
    {
        const index: number = knownResources.findIndex((item: OwnedResource) => item.id === resource.id && item.kind === resource.kind);
        if (index < 0)
        {
            knownResources.push(resource);
        }
        else
        {
            const observed: OwnedResource = knownResources[index]!;
            knownResources[index] = {
                ...observed,
                details: { ...observed.details, ...resource.details },
            };
        }
    }

    const plan: ProvisionPlan = await effects.cleanupPlan(knownResources);
    await effects.revokeStop(plan);
    knownResources.sort((left: OwnedResource, right: OwnedResource) => cleanupRank(left) - cleanupRank(right));
    const destructionReceipts: CleanupReceipt[] = [];
    for (const resource of knownResources)
    {
        const receipt: CleanupReceipt | void = await effects.destroy(plan, resource);
        if (receipt)
        {
            destructionReceipts.push(receipt);
        }
    }
    const after: Inspection = await effects.inspect(plan);
    if (after.presence !== "absent")
    {
        await effects.defer();
        return { state: "deferred" };
    }
    return {
        state: "verified_absent",
        evidence: {
            verifiedAbsentAtMs: effects.now(),
            inventory: after.evidence,
            resources: knownResources.map((resource: OwnedResource) => ({
                id: resource.id,
                kind: resource.kind,
                ownership: resource.ownership,
            })),
            destructionReceipts,
        },
    };
}

/**
 * Assigns a destruction rank so guests are removed before dependent policies.
 * @param resource - Owned resource to rank.
 * @returns Numeric cleanup order.
 */
function cleanupRank(resource: OwnedResource): number
{
    if (resource.kind === "container" || resource.kind === "vm")
    {
        return 0;
    }
    if (resource.kind === "network_policy")
    {
        return 2;
    }
    return 1;
}
