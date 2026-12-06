import { describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import {
    completeReturn,
    DeliverEnvironment,
    TicketReturns,
    type CleanupCompletion,
    type DeliveryStore,
    type Handoff,
    type LostAllocation,
    type ReturnReconciliationPort,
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

describe("environment lifecycle workspaces", () =>
{
    it("only publishes the verified handoff after the store commits it", async () =>
    {
        const store: Mocked<DeliveryStore> = {
            markProvisioning: vi.fn<DeliveryStore["markProvisioning"]>(),
            provisioningLeaseTerms: vi.fn<DeliveryStore["provisioningLeaseTerms"]>().mockResolvedValue({
                requestedSeconds: 900,
                maximumLifetimeSeconds: 3600,
            }),
            completeReady: vi.fn<DeliveryStore["completeReady"]>()
                .mockRejectedValueOnce(new Error("commit failed"))
                .mockResolvedValueOnce(undefined),
        };
        const provisioned: Mock<(ticketId: string) => void> = vi.fn();
        const service: DeliverEnvironment = new DeliverEnvironment(store, () => 1000, provisioned);
        await expect(service.confirm(handoff)).rejects.toThrow("commit failed");
        expect(provisioned).not.toHaveBeenCalled();
        await expect(service.confirm(handoff)).resolves.toBe(true);
        expect(store.completeReady).toHaveBeenLastCalledWith(expect.objectContaining({
            operationId: "create", operationVersion: 3, token: "owner",
            generation: 2, starts: 1000, claimBy: 601000, expires: 901000, renewUntil: 3601000,
        }));
        expect(store.completeReady.mock.invocationCallOrder.at(-1))
            .toBeLessThan(provisioned.mock.invocationCallOrder[0]!);
        expect(provisioned).toHaveBeenCalledExactlyOnceWith("ticket");
    });

    it("holds capacity for an unknown create, and retries the original cleanup", async () =>
    {
        const input: Omit<CleanupCompletion, "now"> = {
            cleanupEvidence: { inventory: "absent" }, operationId: "reclaim",
            allocationId: "allocation", ticketId: "ticket", token: "owner",
            operationVersion: 13, controlVersion: 9,
        };
        const store: Mocked<ReturnStore> = {
            unknownCreateEffects: vi.fn<ReturnStore["unknownCreateEffects"]>()
                .mockResolvedValueOnce(true).mockResolvedValueOnce(false),
            finishCleanup: vi.fn<ReturnStore["finishCleanup"]>().mockResolvedValue(undefined),
        };
        const clock: Mock<() => number> = vi.fn<() => number>().mockReturnValue(5400);
        await expect(completeReturn(store, input, clock)).resolves.toBe(false);
        expect(store.finishCleanup).not.toHaveBeenCalled();
        expect(clock).not.toHaveBeenCalled();
        await expect(completeReturn(store, input, clock)).resolves.toBe(true);
        expect(store.finishCleanup).toHaveBeenCalledExactlyOnceWith({ ...input, now: 5400 });
    });

    it("reconciles the original audit, then applies elapsed deadlines before recalls", async () =>
    {
        const port: Mocked<ReturnReconciliationPort> = {
            terminateAllocated: vi.fn<ReturnReconciliationPort["terminateAllocated"]>().mockResolvedValue(undefined),
            expireDue: vi.fn<ReturnReconciliationPort["expireDue"]>().mockResolvedValue(2),
            reconcileTerminations: vi.fn<ReturnReconciliationPort["reconcileTerminations"]>().mockResolvedValue(3),
        };
        const returns: TicketReturns = new TicketReturns(port, () => 4000, () => "cleanup");
        const loss: LostAllocation = {
            id: "ticket", version: 6, expectedControlVersion: 4, expectedEpoch: 2,
            detail: "absent", auditOperationId: "audit", auditToken: "owner",
            auditOperationVersion: 3,
        };
        await returns.reportResourceLost(loss);
        expect(port.terminateAllocated).toHaveBeenCalledExactlyOnceWith({
            ...loss, phase: "ready", reason: "resource_lost", cleanupId: "cleanup", now: 4000,
            requestHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
        await expect(returns.reconcile()).resolves.toBe(2);
        expect(port.expireDue.mock.invocationCallOrder[0]!)
            .toBeLessThan(port.reconcileTerminations.mock.invocationCallOrder[0]!);
    });
});
