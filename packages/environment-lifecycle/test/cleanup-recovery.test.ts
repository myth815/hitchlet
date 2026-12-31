import { expect, it, vi } from "vitest";
import type { CleanupReceipt, Inspection, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";
import {
    recoverCleanup,
    type CleanupRecoveryResult,
    type CleanupRecoveryEffects,
    type CleanupRecoveryFacts,
} from "../src/cleanup-recovery.js";
import type { ReturnRetention, StorageReturnProgress, StorageReturnReceipt } from "../src/retained-return.js";

const identity: OwnedResource["identity"] = {
    installationId: "installation",
    allocationId: "allocation",
    generation: 1,
    operationId: "create-operation",
    controlVersion: 2,
    purpose: "tenant",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "connection",
};

/**
 * Builds a minimal owned-resource fixture for cleanup reconciliation.
 * @param id - Stable provider resource identifier.
 * @param kind - Kind of the provider resource.
 * @returns Owned resource with fixture identity and evidence.
 */
function resource(id: string, kind: OwnedResource["kind"]): OwnedResource
{
    return {
        id,
        kind,
        ownership: "owned",
        identity,
        contractHash: "contract",
        evidence: {
            artifactDigest: "artifact",
            resourcesHash: "resources",
            networkHash: "network",
            mountsHash: "mounts",
            accessProtocol: "none",
        },
    };
}

const plan: ProvisionPlan = { identity } as ProvisionPlan;
const present: Inspection = {
    presence: "present",
    evidence: {
        completeness: "complete",
        runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
        identity,
        objects: [resource("policy", "network_policy"), resource("vm", "vm")],
    },
};
const absent: Inspection = {
    presence: "absent",
    evidence: {
        completeness: "complete",
        runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
        identity,
    },
};

/** Recorded calls and configured effects for one cleanup test. */
interface CleanupFixture
{
    /** Effect invocation order. */
    readonly calls: string[];
    /** Provider and persistence effects under test. */
    readonly effects: CleanupRecoveryEffects;
}

/**
 * Creates cleanup effects whose call order can be asserted in isolation.
 * @param overrides - Effect replacements for a specific cleanup scenario.
 * @returns Recorded calls and the configured effects.
 */
function fixture(overrides: Partial<CleanupRecoveryEffects> = {}): CleanupFixture
{
    const calls: string[] = [];
    const effects: CleanupRecoveryEffects = {
        now: () => 100,
        createPlan: vi.fn(async () => plan),
        cleanupPlan: vi.fn(async () => plan),
        journaledResources: vi.fn(async () => []),
        inspect: vi.fn(async () => absent),
        revokeStop: vi.fn(async () =>
            { calls.push("stop"); }),
        recordObserved: vi.fn(async () =>
            { calls.push("record"); }),
        hasUnknownCreateEffects: vi.fn(async () => false),
        destroy: vi.fn(async (_plan: ProvisionPlan, item: OwnedResource) =>
            { calls.push(item.kind); return undefined; }),
        defer: vi.fn(async (reason: string | undefined) =>
            { calls.push(`defer:${reason ?? "default"}`); }),
        ...overrides,
    };
    return { calls, effects };
}

const activeCreate: CleanupRecoveryFacts = {
    create: {
        state: "succeeded",
        attemptCount: 1,
        leaseExpiresAtMs: 0,
        hasResolvedContract: true,
    },
};

it("skips provider work only when the durable create facts prove no external create", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture();
    const result: CleanupRecoveryResult = await recoverCleanup({
        create: {
            state: "cancelled",
            attemptCount: 0,
            leaseExpiresAtMs: 0,
            hasResolvedContract: false,
        },
    }, f.effects);
    expect(result.state).toBe("verified_absent");
    expect(f.effects.inspect).not.toHaveBeenCalled();
});

it("reconciles inventory, destroys dependent resources in safe order, then requires absence", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture({
        journaledResources: vi.fn(async () => [resource("container", "container")]),
        inspect: vi.fn<CleanupRecoveryEffects["inspect"]>()
            .mockResolvedValueOnce(present)
            .mockResolvedValueOnce(absent),
    });
    const result: CleanupRecoveryResult = await recoverCleanup(activeCreate, f.effects);
    expect(result.state).toBe("verified_absent");
    expect(f.effects.recordObserved).toHaveBeenCalledWith(present.evidence.objects);
    expect(f.calls.slice(0, 2)).toEqual(["record", "stop"]);
    expect(f.calls.slice(2).sort()).toEqual(["container", "network_policy", "vm"]);
    expect(f.calls.indexOf("network_policy")).toBeGreaterThan(f.calls.indexOf("vm"));
});

it("defers unknown runtime identity without attempting cleanup", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture({
        inspect: vi.fn(async () => ({ presence: "unknown", reason: "runtime_identity_mismatch" })),
    });
    const result: CleanupRecoveryResult = await recoverCleanup(activeCreate, f.effects);
    expect(result).toEqual({ state: "deferred" });
    expect(f.effects.revokeStop).not.toHaveBeenCalled();
    expect(f.effects.defer).toHaveBeenCalledWith("create_runtime_unknown");
});

const retention: ReturnRetention = {
    system: true,
    workspaceSlotIds: ["data", "project"],
    checkout: true,
    retainExecution: false,
};
const saveReceipt: StorageReturnReceipt["saveReceipt"] & Readonly<Record<string, unknown>> = {
    operationId: "save-operation", stopPointId: "stopped-together", kind: "checkout", checkoutId: "checkout",
    system: { versionId: "system-version", receiptId: "system-receipt" }, workspaces: [], execution: { state: "not_requested" },
};
const completeHandoff: StorageReturnReceipt = {
    saveReceipt,
    transferredResources: [{ kind: "volume", id: "data" }],
};
const retainedCreate: CleanupRecoveryFacts = {
    ...activeCreate, retention, saveOperationId: saveReceipt.operationId, saveCheckoutId: "checkout",
};

it.each(["partial", "unknown"] as const)("keeps the original resources when Storage reports %s", async (state) =>
{
    const progress: StorageReturnProgress = { state, computeExit: { verifiedAtMs: 100, evidenceRef: "native-exit" } };
    const f: CleanupFixture = fixture({
        journaledResources: vi.fn(async () => [resource("data", "volume"), resource("project", "volume")]),
        inspect: vi.fn(async () => ({ presence: "unknown", reason: "native_inventory_failed" })),
        reconcileStorageReturn: vi.fn(async () => progress),
        reconcileMissingParent: vi.fn(),
        recordReturnProgress: vi.fn(),
    });
    await expect(recoverCleanup(retainedCreate, f.effects)).resolves.toEqual({ state: "deferred" });
    expect(f.effects.recordReturnProgress).toHaveBeenCalledWith({ computeExit: progress.computeExit });
    expect(f.effects.defer).toHaveBeenCalledWith(`return_storage_${state}`);
    expect(f.effects.reconcileMissingParent).not.toHaveBeenCalled();
    expect(f.effects.revokeStop).not.toHaveBeenCalled();
    expect(f.effects.destroy).not.toHaveBeenCalled();
});

it("requires the cleanup receipt write before deleting any original native object", async () =>
{
    const f: CleanupFixture = fixture({
        inspect: vi.fn(async () => present),
        reconcileStorageReturn: vi.fn(async () => ({ state: "complete", receipt: completeHandoff })),
        recordReturnProgress: vi.fn().mockRejectedValue(new Error("cleanup owner changed")),
    });
    await expect(recoverCleanup(retainedCreate, f.effects)).rejects.toThrow("cleanup owner changed");
    expect(f.effects.destroy).not.toHaveBeenCalled();
});

it("preserves all originals when the receipt omitted a selected Workspace slot", async () =>
{
    const chosenVersions: ReturnRetention = { ...retention, checkout: false };
    const selectedReceipt: typeof saveReceipt = {
        operationId: saveReceipt.operationId, stopPointId: saveReceipt.stopPointId, kind: "versions",
        system: { versionId: "system-version", receiptId: "system-receipt" },
        workspaces: [{ slotId: "data", versionId: "data-version", receiptId: "data-receipt" }],
    };
    const f: CleanupFixture = fixture({
        inspect: vi.fn(async () => present),
        reconcileStorageReturn: vi.fn(async () => ({ state: "complete", receipt: { ...completeHandoff, saveReceipt: selectedReceipt } })),
        recordReturnProgress: vi.fn(),
    });
    await expect(recoverCleanup({ ...retainedCreate, retention: chosenVersions }, f.effects)).rejects.toThrow("Invalid Storage return receipt");
    expect(f.effects.recordReturnProgress).not.toHaveBeenCalled();
    expect(f.effects.destroy).not.toHaveBeenCalled();
});

it("keeps original resources when Storage publishes a different Checkout than the preallocated one", async () =>
{
    const f: CleanupFixture = fixture({
        reconcileStorageReturn: vi.fn(async () => ({ state: "complete", receipt: completeHandoff })),
        recordReturnProgress: vi.fn(),
    });
    await expect(recoverCleanup({ ...retainedCreate, saveCheckoutId: "other-checkout" }, f.effects))
        .rejects.toThrow("Invalid Storage return receipt");
    expect(f.effects.recordReturnProgress).not.toHaveBeenCalled();
    expect(f.effects.destroy).not.toHaveBeenCalled();
});

it("cold recovery removes only originals that remain outside the committed handoff", async () =>
{
    const f: CleanupFixture = fixture({
        journaledResources: vi.fn(async () => [resource("data", "volume"), resource("project", "volume"), resource("vm", "vm")]),
        inspect: vi.fn<CleanupRecoveryEffects["inspect"]>().mockResolvedValueOnce(present).mockResolvedValueOnce(absent),
        reconcileStorageReturn: vi.fn(),
    });
    await expect(recoverCleanup({ ...retainedCreate, returnHandoff: completeHandoff }, f.effects)).resolves.toMatchObject({
        state: "verified_absent",
        evidence: { returnHandoff: completeHandoff },
    });
    expect(f.effects.reconcileStorageReturn).not.toHaveBeenCalled();
    expect(f.effects.destroy).toHaveBeenCalledWith(plan, resource("project", "volume"));
    expect(f.effects.destroy).not.toHaveBeenCalledWith(plan, resource("data", "volume"));
    expect(f.effects.revokeStop).not.toHaveBeenCalled();
});

it("requires a separate execution receipt before completing an execution retention request", async () =>
{
    const f: CleanupFixture = fixture({
        reconcileStorageReturn: vi.fn(async () => ({ state: "complete", receipt: completeHandoff })),
        recordReturnProgress: vi.fn(),
    });
    await expect(recoverCleanup({ ...retainedCreate, retention: { ...retention, retainExecution: true } }, f.effects))
        .rejects.toThrow("Invalid Storage return receipt");
    expect(f.effects.recordReturnProgress).not.toHaveBeenCalled();
    expect(f.effects.revokeStop).not.toHaveBeenCalled();
    expect(f.effects.destroy).not.toHaveBeenCalled();
});

it("waits for compute exit when saved execution takes ownership of the original native VM", async () =>
{
    const checkpoint: typeof saveReceipt = { ...saveReceipt, execution: { state: "retained", checkpointId: "saved-execution" } };
    const receipt: StorageReturnReceipt = {
        ...completeHandoff, saveReceipt: checkpoint,
        transferredResources: [{ kind: "vm", id: "vm" }],
    };
    const f: CleanupFixture = fixture({
        inspect: vi.fn(async () => present),
        reconcileStorageReturn: vi.fn(async () => ({ state: "complete", receipt })),
        recordReturnProgress: vi.fn(),
    });
    await expect(recoverCleanup({ ...retainedCreate, retention: { ...retention, retainExecution: true } }, f.effects))
        .resolves.toEqual({ state: "deferred" });
    expect(f.effects.defer).toHaveBeenCalledWith("return_compute_exit_unverified");
    expect(f.effects.recordReturnProgress).not.toHaveBeenCalled();
    expect(f.effects.destroy).not.toHaveBeenCalled();
});

it("records verified native compute absence before a later disk cleanup error", async () =>
{
    const vmReceipt: CleanupReceipt = {
        identity, runtime: identity, resourceId: "vm", kind: "vm", presence: "absent",
        networkRules: "not_applicable", verifiedAtMs: 100,
    };
    const f: CleanupFixture = fixture({
        inspect: vi.fn(async () => present),
        journaledResources: vi.fn(async () => [resource("project", "volume")]),
        destroy: vi.fn(async (_plan: ProvisionPlan, item: OwnedResource): Promise<CleanupReceipt> =>
        {
            if (item.kind !== "vm")
            {
                throw new Error("volume unavailable");
            }
            return vmReceipt;
        }),
        recordReturnProgress: vi.fn(),
    });
    await expect(recoverCleanup(activeCreate, f.effects)).rejects.toThrow("volume unavailable");
    expect(f.effects.recordReturnProgress).toHaveBeenCalledWith({ computeExit: { verifiedAtMs: 100, destructionReceipts: [vmReceipt] } });
});
