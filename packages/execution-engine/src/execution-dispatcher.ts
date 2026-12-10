import type {
    CleanupReceipt,
    ExecutionPort,
    Inspection,
    InventoryEvidence,
    MissingParentCleanup,
    OwnedResource,
    ProvisionPlan,
    ReadyReceipt,
    ResourceJournal,
} from "@hitchlet/execution-contract";
import {
    executionEnabled,
    isExecutionMode,
    type ExecutionMode,
    type ExecutionSelection,
} from "./execution-registry.js";

/** Selects the adapter from the immutable node configuration frozen into a plan. */
export class ExecutionProviderDispatcher implements ExecutionPort
{
    /**
     * Registers provider implementations and the modes allowed to start new work.
     * @param providers - Provider implementations keyed by their frozen mode.
     * @param enabledExecutionMode - Modes permitted to start provisioning side effects.
     */
    public constructor(
        private readonly providers: Readonly<Partial<Record<ExecutionMode, ExecutionPort>>>,
        private readonly enabledExecutionMode?: ExecutionSelection,
    )
    {
    }

    /**
     * Resolves the provider fixed by the frozen plan.
     * @param plan - Provision plan containing its immutable execution mode.
     * @returns The registered provider for the frozen mode.
     * @throws {Error} The frozen mode is invalid or its provider is unavailable.
     */
    private provider(plan: ProvisionPlan): ExecutionPort
    {
        const mode: unknown = plan.runtimeConfig?.executionMode;
        if (!isExecutionMode(mode))
        {
            throw new Error("Frozen execution mode is unavailable");
        }
        const provider: ExecutionPort | undefined = this.providers[mode];
        if (!provider)
        {
            throw new Error(`Frozen ${mode} execution provider is unavailable`);
        }
        return provider;
    }

    /**
     * Resolves provider-specific mount locations for the frozen plan.
     * @param plan - Original immutable provision plan.
     * @returns Provider-resolved mount descriptions.
     * @throws {Error} The provider cannot resolve mounts or new provisioning is disabled.
     */
    public async resolveMounts(
        plan: ProvisionPlan,
    ): Promise<ProvisionPlan["resolved"]["mounts"]>
    {
        if (plan.executionPhase !== "cleanup" && plan.executionPhase !== "observe")
        {
            this.assertProvisionEnabled(plan);
        }
        const provider: ExecutionPort = this.provider(plan);
        if (!provider.resolveMounts)
        {
            throw new Error("Frozen provider cannot resolve mounts");
        }
        return provider.resolveMounts(plan);
    }

    /**
     * Creates provider-owned resources and records each side effect through its journal.
     * @param plan - Original immutable provision plan.
     * @param journal - Durable journal for effects and resource receipts.
     * @returns Created resources owned by the allocation.
     * @throws {Error} New provisioning is disabled for the frozen mode.
     */
    public create(
        plan: ProvisionPlan,
        journal: ResourceJournal,
    ): Promise<readonly OwnedResource[]>
    {
        this.assertProvisionEnabled(plan);
        return this.provider(plan).create(plan, journal);
    }

    /**
     * Inspects provider-owned state without changing the frozen plan.
     * @param plan - Original immutable provision plan.
     * @returns Current presence and inventory evidence.
     */
    public inspect(plan: ProvisionPlan): Promise<Inspection>
    {
        return this.provider(plan).inspect(plan);
    }

    /**
     * Verifies readiness after the provider has returned complete inventory.
     * @param plan - Original immutable provision plan.
     * @param inventory - Complete provider inventory for this operation.
     * @returns A receipt that binds readiness to the original plan.
     * @throws {Error} New readiness work is disabled for the frozen mode.
     */
    public ready(
        plan: ProvisionPlan,
        inventory: InventoryEvidence,
    ): Promise<ReadyReceipt>
    {
        this.assertProvisionEnabled(plan);
        return this.provider(plan).ready(plan, inventory);
    }

    /**
     * Revokes provider access and stops the owned environment.
     * @param plan - Original immutable provision plan.
     */
    public revokeStop(plan: ProvisionPlan): Promise<void>
    {
        return this.provider(plan).revokeStop(plan);
    }

    /**
     * Retires access material for a provider whose allocation is confirmed absent.
     * @param plan - Original allocation and cleanup fence.
     * @returns Cleared secret reference, when the provider had one.
     */
    public async retireAccessMaterial(plan: ProvisionPlan): Promise<string | undefined>
    {
        return this.provider(plan).retireAccessMaterial?.(plan);
    }

    /**
     * Checks the frozen provider's native parent and independent cleanup effects.
     * @param plan - Original cleanup plan with its persisted resource journal.
     * @returns Native containment and independent cleanup evidence, when applicable.
     */
    public async reconcileMissingParent(plan: ProvisionPlan): Promise<MissingParentCleanup | undefined>
    {
        return this.provider(plan).reconcileMissingParent?.(plan);
    }

    /**
     * Removes one owned provider resource and returns its cleanup receipt.
     * @param plan - Original immutable provision plan.
     * @param resource - Provider-owned object from the durable resource journal.
     * @returns The provider's cleanup receipt, or undefined when it exposes none.
     */
    public destroy(
        plan: ProvisionPlan,
        resource: OwnedResource,
    ): Promise<CleanupReceipt | void>
    {
        return this.provider(plan).destroy(plan, resource);
    }

    /**
     * Rejects new provisioning side effects when the configured modes exclude the plan.
     * @param plan - Original immutable provision plan.
     * @throws {Error} The mode is unavailable or new execution is disabled.
     */
    private assertProvisionEnabled(plan: ProvisionPlan): void
    {
        const mode: unknown = plan.runtimeConfig?.executionMode;
        if (!isExecutionMode(mode))
        {
            throw new Error("Frozen execution mode is unavailable");
        }
        if (!executionEnabled(this.enabledExecutionMode ?? "disabled", mode))
        {
            throw new Error(`New ${mode} execution is disabled`);
        }
    }
}
