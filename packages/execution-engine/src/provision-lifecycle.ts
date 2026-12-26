import type { Inspection, OwnedResource, ReadyReceipt } from "@hitchlet/execution-contract";

/** Subject category for a frozen allocation provision operation. */
export type ProvisionSubject = "tenant" | "validation" | "infrastructure";

/** Decoded lifecycle facts needed to select provision behavior. */
export interface ProvisionLifecycleFacts
{
    /** Category of allocation operation. */
    readonly subject: ProvisionSubject;
    /** Requires proof of the guest and its native Engine for a platform Ticket. */
    readonly managedHyperVUbuntu?: boolean;
    /** Whether the accepted allocation still desires present resources. */
    readonly desiredPresent: boolean;
    /** Whether allocation control still matches the accepted operation. */
    readonly controlCurrent: boolean;
    /** Whether the original operation deadline has not passed. */
    readonly beforeDeadline: boolean;
    /** Whether the current attempt may create native resources. */
    readonly allowCreate: boolean;
    /** Whether the existing container is awaiting readiness. */
    readonly containerReadinessPending: boolean;
    /** A confirmed Docker exit resumes the same reserved resources without a new admission. */
    readonly restartExisting?: boolean;
    /** Whether the operation requires ownership checks around readiness. */
    readonly requireOwnershipFence: boolean;
}

/** Concrete provider, journal, and lifecycle effects bound to one operation claim. */
export interface ProvisionLifecycleEffects
{
    /**
     * Moves a tenant Ticket or validation into its running phase.
     */
    begin(): Promise<void>;
    /**
     * Reads provider inventory and validates it against the frozen plan.
     * @returns Current provider inspection.
     */
    inspect(): Promise<Inspection>;
    /**
     * Reads current node admission before a create side effect.
     * @returns Whether the node currently admits creation.
     */
    admissionOpen(): Promise<boolean>;
    /**
     * Executes the original provider create and its durable resource journal.
     * @param inspection - Authoritative provider inventory from the same attempt.
     * @returns Complete current inventory when the provider confirmed it within this attempt.
     */
    create(inspection: Inspection): Promise<Inspection | void>;
    /**
     * Persists provider objects confirmed by a complete inspection.
     * @param resources - Complete observed resource set.
     */
    recordObserved(resources: readonly OwnedResource[]): Promise<void>;
    /**
     * Checks for any create intent whose remote outcome is still unknown.
     * @returns Whether an unresolved create effect remains.
     */
    hasUnknownCreateEffects(): Promise<boolean>;
    /**
     * Revalidates ownership before and after provider readiness.
     */
    assertActive(): Promise<void>;
    /**
     * Obtains a provider readiness receipt from the current inventory.
     * @param inspection - Complete present-resource inventory.
     * @returns Provider readiness evidence for the allocation.
     */
    ready(
        inspection: Extract<
            Inspection,
            {
                /** Present-inventory discriminator. */
                presence: "present";
            }
        >,
    ): Promise<ReadyReceipt>;
    /**
     * Validates receipt identity, manifest, contract, and resource evidence.
     * @param resources - Complete observed resource set.
     * @param receipt - Provider readiness evidence.
     * @returns Whether the receipt matches the frozen allocation.
     */
    receiptMatches(resources: readonly OwnedResource[], receipt: ReadyReceipt): boolean;
    /**
     * Atomically completes platform infrastructure after guest identity checks.
     * @param receipt - Provider readiness evidence.
     * @param resources - Complete observed resource set.
     */
    completeInfrastructure(receipt: ReadyReceipt, resources: readonly OwnedResource[]): Promise<void>;
    /**
     * Completes a validation report and its persisted evidence.
     * @param receipt - Provider readiness evidence.
     * @param resources - Complete observed resource set.
     */
    completeValidation(receipt: ReadyReceipt, resources: readonly OwnedResource[]): Promise<void>;
    /**
     * Commits the tenant handoff; false means the original Ticket is no longer eligible.
     * @param receipt - Provider readiness evidence.
     * @param resources - Complete observed resource set.
     * @returns Whether the original Ticket was eligible for handoff.
     */
    completeTenant(receipt: ReadyReceipt, resources: readonly OwnedResource[]): Promise<boolean>;
    /**
     * Defers the current operation without releasing its allocation claim.
     * @param reason - Optional reason the operation was deferred.
     */
    defer(reason?: string): Promise<void>;
}

/**
 * Executes one frozen provision lifecycle while adapters perform concrete side effects.
 * @param facts - Validated lifecycle facts for the frozen allocation.
 * @param effects - Provider and persistence effects bound to its claim.
 */
export async function executeProvisionLifecycle(
    facts: ProvisionLifecycleFacts,
    effects: ProvisionLifecycleEffects,
): Promise<void>
{
    if (facts.subject !== "infrastructure")
    {
        await effects.begin();
    }
    if (!facts.desiredPresent || !facts.controlCurrent || !facts.beforeDeadline)
    {
        await effects.defer();
        return;
    }

    let inspection: Inspection = await effects.inspect();
    if (inspection.presence === "unknown")
    {
        await effects.defer();
        return;
    }
    if (
        facts.allowCreate &&
        !facts.containerReadinessPending &&
        (facts.restartExisting || await effects.admissionOpen()) &&
        (inspection.presence === "absent" || inspection.presence === "present")
    )
    {
        inspection = (await effects.create(inspection)) ?? (await effects.inspect());
    }
    if (inspection.presence !== "present" || inspection.evidence.completeness !== "complete")
    {
        await effects.defer();
        return;
    }
    const resources: readonly OwnedResource[] = inspection.evidence.objects;
    await effects.recordObserved(resources);
    if (await effects.hasUnknownCreateEffects())
    {
        await effects.defer("create_effect_outcome_unknown");
        return;
    }
    if (facts.requireOwnershipFence)
    {
        await effects.assertActive();
    }
    const receipt: ReadyReceipt = await effects.ready(inspection);
    if (facts.requireOwnershipFence)
    {
        await effects.assertActive();
    }
    if (!effects.receiptMatches(resources, receipt))
    {
        await effects.defer("ready_evidence_mismatch");
        return;
    }

    if (facts.subject === "infrastructure" || facts.managedHyperVUbuntu === true)
    {
        if (
            !receipt.infrastructure ||
            !resources.some(
                (resource: OwnedResource) =>
                    resource.kind === "vm" &&
                    resource.ownership === "owned" &&
                    resource.id === receipt.infrastructure?.vmId,
            )
        )
        {
            await effects.defer("ubuntu_vm_identity_mismatch");
            return;
        }
        if (facts.subject === "infrastructure")
        {
            await effects.completeInfrastructure(receipt, resources);
            return;
        }
    }
    if (facts.subject === "validation")
    {
        await effects.completeValidation(receipt, resources);
        return;
    }
    if (!(await effects.completeTenant(receipt, resources)))
    {
        await effects.defer();
    }
}
