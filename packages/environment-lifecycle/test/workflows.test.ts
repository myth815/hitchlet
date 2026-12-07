import { describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import type { EnvironmentLifecycleFacts } from "@hitchlet/contracts/environment-lifecycle";
import {
    completeReturn,
    DeliverEnvironment,
    type CleanupCompletion,
    type DeliveryStore,
    type Handoff,
    type ReturnStore,
} from "@hitchlet/environment-lifecycle";

const handoff: Handoff = {
    receipt: {
        identity: {
            runtimeIdentityId: "runtime", connectionRevisionId: "revision",
            installationId: "installation", allocationId: "allocation",
            generation: 2, operationId: "create", controlVersion: 4, purpose: "tenant",
        },
        artifactDigest: "image", contractHash: "contract", manifestId: "manifest",
        manifestHash: "hash", objectIds: [],
        effectiveResources: {
            limits: { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 0 },
            cpuEnforcement: "hard", memoryEnforcement: "hard",
            scratchEnforcement: "best_effort", acceleratorAssignments: [],
        },
        networkRevisionId: "network", networkContractHash: "network-hash",
        mountContractHash: "mounts-hash", accessProtocol: "none",
        bootstrapComplete: true, offlineLeaseEnforcement: "unsupported",
    },
    executionMode: "simulator", operationId: "create", token: "owner",
    operationVersion: 3, allocationId: "allocation", generation: 2,
    controlVersion: 4, ticketId: "ticket", contractId: "contract", objects: [],
    provisionDeadline: 2000,
};

const preparing: EnvironmentLifecycleFacts = {
    allocationId: "allocation",
    generation: 2,
    controlVersion: 4,
    desiredState: "present",
    observedState: "creating",
    cleanupStatus: "pending",
    drainRequested: false,
    deliveryVerified: false,
    cleanupRunning: false,
};

describe("environment lifecycle workspaces", () =>
{
    it("only hands off current native proof and keeps the original operation intact on retry", async () =>
    {
        const store: Mocked<DeliveryStore> = {
            readEnvironmentLifecycle: vi.fn<DeliveryStore["readEnvironmentLifecycle"]>().mockResolvedValue(preparing),
            commitVerifiedHandoff: vi.fn<DeliveryStore["commitVerifiedHandoff"]>()
                .mockRejectedValueOnce(new Error("commit failed"))
                .mockResolvedValueOnce(true),
        };
        const service: DeliverEnvironment = new DeliverEnvironment(store);
        await expect(service.confirm({ ...handoff, operationId: "other-operation" })).resolves.toBe(false);
        expect(store.commitVerifiedHandoff).not.toHaveBeenCalled();
        await expect(service.confirm(handoff)).rejects.toThrow("commit failed");
        await expect(service.confirm(handoff)).resolves.toBe(true);
        expect(store.commitVerifiedHandoff.mock.calls).toEqual([[handoff], [handoff]]);
        store.readEnvironmentLifecycle.mockResolvedValue({ ...preparing, desiredState: "absent", controlVersion: 5 });
        await expect(service.confirm(handoff)).resolves.toBe(false);
        expect(store.commitVerifiedHandoff).toHaveBeenCalledTimes(2);
    });

    it("holds capacity for an unknown create, and retries the original cleanup", async () =>
    {
        const input: Omit<CleanupCompletion, "now"> = {
            cleanupEvidence: { inventory: "absent" }, operationId: "reclaim",
            allocationId: "allocation", ticketId: "ticket", token: "owner",
            generation: 2, operationVersion: 13, controlVersion: 9,
        };
        const store: Mocked<ReturnStore> = {
            readEnvironmentLifecycle: vi.fn<ReturnStore["readEnvironmentLifecycle"]>()
                .mockResolvedValue({ ...preparing, desiredState: "absent", controlVersion: 9 }),
            unknownCreateEffects: vi.fn<ReturnStore["unknownCreateEffects"]>()
                .mockResolvedValueOnce(true).mockResolvedValueOnce(false),
            finishCleanup: vi.fn<ReturnStore["finishCleanup"]>().mockResolvedValue(undefined),
        };
        const clock: Mock<() => number> = vi.fn<() => number>().mockReturnValue(5400);
        await expect(completeReturn(store, { ...input, generation: 5 }, clock)).resolves.toBe(false);
        expect(store.unknownCreateEffects).not.toHaveBeenCalled();
        await expect(completeReturn(store, input, clock)).resolves.toBe(false);
        expect(store.finishCleanup).not.toHaveBeenCalled();
        expect(clock).not.toHaveBeenCalled();
        await expect(completeReturn(store, input, clock)).resolves.toBe(true);
        expect(store.finishCleanup).toHaveBeenCalledExactlyOnceWith({ ...input, now: 5400 });
    });
});
