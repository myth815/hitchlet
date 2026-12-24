import type { ToolPackUnmountReceipt } from "@hitchlet/contracts";
import type { LeaseAccessContext } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { expect, it, vi, type Mock } from "vitest";
import {
    ToolPackActivations,
    type AttachToolPackAtRuntime,
    type DetachToolPackAtRuntime,
    type ToolActivationRequest,
    type ToolActivationStore,
    type ToolActivationSubject,
    type ToolDeactivationRequest,
    type ToolMountOperation,
    type ToolPackRuntimeTarget,
    type ToolUnmountOperation,
} from "@hitchlet/tooling";

const target: ToolPackRuntimeTarget = {
    allocationId: "allocation",
    generation: 1,
    containerId: "fixture-container",
    connectionRevisionId: "connection",
    runtimeIdentityId: "runtime",
    nodeId: "node",
};

/** Activation store double covering the exact unmount path. */
class UnmountStore implements ToolActivationStore
{
    /** Number of confirmed unmount receipts. */
    public confirmations: number = 0;

    /**
     * Returns the original workload for the current lease.
     * @param _request - Owner-scoped activation request.
     * @returns Original workload identity.
     */
    public async readTarget(
        _request: ToolActivationSubject,
    ): Promise<ToolPackRuntimeTarget>
    {
        return target;
    }

    /**
     * Rejects the unused mount path.
     * @param _request - Original mount request.
     * @param _workload - Original workload identity.
     * @param _digest - Package digest.
     * @returns Never resolves.
     */
    public async prepare(
        _request: ToolActivationRequest,
        _workload: ToolPackRuntimeTarget,
        _digest: string,
    ): Promise<ToolMountOperation>
    {
        throw new Error("Mount is not expected");
    }

    /**
     * Rejects the unused mount confirmation path.
     * @param _request - Original mount request.
     * @param _operation - Original mount operation.
     */
    public async confirm(
        _request: ToolActivationRequest,
        _operation: ToolMountOperation,
    ): Promise<void>
    {
        throw new Error("Mount confirmation is not expected");
    }

    /**
     * Resolves the durable detach identity for the original mount.
     * @param request - Exact owner-scoped unmount request.
     * @param _workload - Current authorized workload.
     * @returns Unconfirmed detach operation.
     */
    public async prepareUnmount(
        request: ToolDeactivationRequest,
        _workload: ToolPackRuntimeTarget,
    ): Promise<ToolUnmountOperation>
    {
        expect(request.mountOperationId).toBe("mount-operation");
        return { operationId: "unmount-operation", confirmed: false };
    }

    /**
     * Records the verified detach receipt.
     * @param _request - Original owner-scoped unmount request.
     * @param _operation - Verified detach operation.
     */
    public async confirmUnmount(
        _request: ToolDeactivationRequest,
        _operation: ToolUnmountOperation,
    ): Promise<void>
    {
        this.confirmations++;
    }

    /**
     * Read current owner-scoped lease facts for the unmount.
     * @param ticketId - Original Ticket identity.
     * @param consumerId - Authenticated owner.
     * @returns Current lease context.
     */
    public async readLeaseAccessContext(
        ticketId: string,
        consumerId: string,
    ): Promise<LeaseAccessContext>
    {
        expect({ ticketId, consumerId }).toEqual({
            ticketId: "ticket",
            consumerId: "consumer",
        });
        return {
            leaseId: "lease",
            leaseVersion: 1,
            executionMode: "docker",
            accessSecretRef: null,
            readAcceptedRequest: (): unknown => null,
            readDeliveryAccess: (): unknown => null,
            facts: {
                phase: "ready",
                leaseState: "active",
                desiredState: "present",
                observedState: "running",
                claimedAtMs: 900,
                generation: 1,
                expiresAtMs: 10_000,
                storageRevoked: false,
                networkRevoked: false,
            },
        };
    }

}

it("journals an exact unmount through the injected detach port", async () =>
{
    const store: UnmountStore = new UnmountStore();
    const attach: Mock<AttachToolPackAtRuntime> =
        vi.fn<AttachToolPackAtRuntime>();
    const detach: Mock<DetachToolPackAtRuntime> =
        vi.fn<DetachToolPackAtRuntime>().mockResolvedValue(undefined);
    const usage: LeaseUsagePort = { isUsable: (): boolean => true };
    const toolkit: ToolPackActivations = new ToolPackActivations(
        store,
        store,
        usage,
        {},
        attach,
        (): number => 1000,
        undefined,
        detach,
    );
    const receipt: ToolPackUnmountReceipt = await toolkit.unmount(
        "consumer",
        "ticket",
        "git",
        undefined,
        {
            leaseId: "lease",
            generation: 1,
            mountOperationId: "mount-operation",
        },
    );
    expect(receipt).toEqual({
        ticketId: "ticket",
        leaseId: "lease",
        generation: 1,
        toolId: "git",
        mountOperationId: "mount-operation",
        operationId: "unmount-operation",
        status: "unmounted",
    });
    expect(detach).toHaveBeenCalledExactlyOnceWith(
        target,
        "unmount-operation",
        "git",
        expect.any(Function),
    );
    expect(store.confirmations).toBe(1);
});
