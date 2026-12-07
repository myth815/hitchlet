import type { OwnedResource, ReadyReceipt } from "@hitchlet/execution-contract";
import type {
    EnvironmentDeliveryPort,
    EnvironmentHandoff,
    ReadyEnvironmentHandoff,
} from "@hitchlet/contracts/lease-environment";
import {
    EnvironmentLifecycleAction,
    type EnvironmentLifecycleFacts,
} from "@hitchlet/contracts/environment-lifecycle";
import { Environment } from "@hitchlet/environments";

export type { ProvisioningLeaseTerms } from "@hitchlet/contracts/lease-environment";

/** Verified allocation and its original execution fence using Hitchlet's native evidence types. */
export type Handoff = EnvironmentHandoff<ReadyReceipt, OwnedResource>;

/** Verified handoff and its initial lease window, ready for a single commit. */
export type ReadyHandoff = ReadyEnvironmentHandoff<ReadyReceipt, OwnedResource>;

/** Dependencies for the Environment side of a verified handoff. */
export interface DeliveryStore
{
    /**
     * Loads the current allocation facts for the original handoff.
     * @param allocationId - Stable allocation identity in the verified evidence.
     * @returns The current allocation facts when the environment still exists.
     */
    readEnvironmentLifecycle(allocationId: string): Promise<EnvironmentLifecycleFacts | undefined>;

    /**
     * Commits the verified evidence with the effects assembled by the caller.
     * @param input - Original handoff and execution fence.
     * @returns Whether the handoff remained eligible for commitment.
     * @remarks The implementation rechecks eligibility and applies companion writes atomically.
     */
    commitVerifiedHandoff(input: Handoff): Promise<boolean>;
}

/** Verifies that delivery evidence still targets the same Environment before handing it off for commitment. */
export class DeliverEnvironment implements EnvironmentDeliveryPort<ReadyReceipt, OwnedResource>
{
    /**
     * Connects the native handoff to its allocation facts and atomic transaction.
     * @param store - Allocation identity read and verified delivery write ports.
     */
    public constructor(private readonly store: DeliveryStore)
    {
    }

    /**
     * Accepts evidence only for the current physical allocation and intent.
     * @param input - Verified resources, receipt and claimed operation identity.
     * @returns Whether the composed transaction accepted the handoff.
     */
    public async confirm(input: Handoff): Promise<boolean>
    {
        const facts: EnvironmentLifecycleFacts | undefined = await this.store.readEnvironmentLifecycle(input.allocationId);
        const identity: ReadyReceipt["identity"] = input.receipt.identity;
        if (
            !facts ||
            identity.allocationId !== input.allocationId ||
            identity.generation !== input.generation ||
            identity.controlVersion !== input.controlVersion ||
            identity.operationId !== input.operationId ||
            !new Environment(facts).allows(EnvironmentLifecycleAction.ConfirmDelivery, input)
        )
        {
            return false;
        }
        return this.store.commitVerifiedHandoff(input);
    }
}
