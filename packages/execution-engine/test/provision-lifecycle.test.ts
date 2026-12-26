import { expect, it, vi } from "vitest";
import type { Inspection, OwnedResource, ProvisionPlan, ReadyReceipt } from "@hitchlet/execution-contract";
import {
    executeProvisionLifecycle,
    type ProvisionLifecycleFacts,
    type ProvisionLifecycleEffects,
} from "@hitchlet/execution-engine";

const identity: ProvisionPlan["identity"] = {
    installationId: "installation",
    allocationId: "allocation",
    generation: 1,
    operationId: "operation",
    controlVersion: 1,
    purpose: "tenant",
    runtimeIdentityId: "runtime",
    connectionRevisionId: "connection",
};
const resource: OwnedResource = {
    id: "vm-1",
    kind: "vm",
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
const present: Inspection = {
    presence: "present",
    evidence: {
        completeness: "complete",
        runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
        identity,
        objects: [resource],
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
const receipt: ReadyReceipt = {} as ReadyReceipt;
const facts: ProvisionLifecycleFacts = {
    subject: "tenant" as const,
    desiredPresent: true,
    controlCurrent: true,
    beforeDeadline: true,
    allowCreate: true,
    containerReadinessPending: false,
    requireOwnershipFence: true,
};

/** Recorded calls and configured effects for one provision lifecycle test. */
interface ProvisionFixture
{
    /** Lifecycle effect invocation order. */
    readonly calls: string[];
    /** Provider and persistence effects under test. */
    readonly effects: ProvisionLifecycleEffects;
}

/**
 * Creates lifecycle effects that record ordering and allow scenario overrides.
 * @param overrides - Effect replacements for one lifecycle case.
 * @returns Recorded calls and configured lifecycle effects.
 */
function fixture(overrides: Partial<ProvisionLifecycleEffects> = {}): ProvisionFixture
{
    const calls: string[] = [];
    const effects: ProvisionLifecycleEffects = {
        begin: vi.fn(async () =>
            { calls.push("begin"); }),
        inspect: vi.fn<ProvisionLifecycleEffects["inspect"]>()
            .mockResolvedValueOnce(absent)
            .mockResolvedValueOnce(present),
        admissionOpen: vi.fn(async () =>
            { calls.push("admission"); return true; }),
        create: vi.fn(async () =>
            { calls.push("create"); }),
        recordObserved: vi.fn(async () =>
            { calls.push("record"); }),
        hasUnknownCreateEffects: vi.fn(async () => false),
        assertActive: vi.fn(async () =>
            { calls.push("fence"); }),
        ready: vi.fn(async () =>
            { calls.push("ready"); return receipt; }),
        receiptMatches: vi.fn(() => true),
        completeInfrastructure: vi.fn(async () =>
            { calls.push("complete-infrastructure"); }),
        completeValidation: vi.fn(async () =>
            { calls.push("complete-validation"); }),
        completeTenant: vi.fn(async () =>
            { calls.push("complete-tenant"); return true; }),
        defer: vi.fn(async (reason: string | undefined) =>
            { calls.push(`defer:${reason ?? "default"}`); }),
        ...overrides,
    };
    return { calls, effects };
}

it("preserves the ordered tenant lifecycle from phase begin through fenced readiness and handoff", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture();
    await executeProvisionLifecycle(facts, f.effects);
    expect(f.calls).toEqual([
        "begin", "admission", "create", "record", "fence", "ready", "fence", "complete-tenant",
    ]);
    expect(f.effects.inspect).toHaveBeenCalledTimes(2);
});

it("stops on unknown inventory and never creates or reaches readiness", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture({
        inspect: vi.fn(async () => ({ presence: "unknown", reason: "inventory_incomplete" })),
    });
    await executeProvisionLifecycle(facts, f.effects);
    expect(f.calls).toEqual(["begin", "defer:default"]);
    expect(f.effects.create).not.toHaveBeenCalled();
});

it("passes the exact inventory from the same create attempt through the existing readiness fences", async () =>
{
    const f: ReturnType<typeof fixture> = fixture({
        create: vi.fn<ProvisionLifecycleEffects["create"]>().mockResolvedValue(present),
    });
    await executeProvisionLifecycle(facts, f.effects);
    expect(f.effects.inspect).toHaveBeenCalledOnce();
    expect(f.effects.recordObserved).toHaveBeenCalledWith([resource]);
    expect(f.effects.assertActive).toHaveBeenCalledTimes(2);
    expect(f.effects.ready).toHaveBeenCalledWith(present);
    expect(f.effects.completeTenant).toHaveBeenCalledWith(receipt, [resource]);
});

it("keeps provider side effects off when lifecycle facts fail before inspection", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture();
    await executeProvisionLifecycle({ ...facts, controlCurrent: false }, f.effects);
    expect(f.calls).toEqual(["begin", "defer:default"]);
    expect(f.effects.inspect).not.toHaveBeenCalled();
});

it("does not make readiness decisions while a create effect remains unresolved", async () =>
    {
    const f: ReturnType<typeof fixture> = fixture({
        inspect: vi.fn<ProvisionLifecycleEffects["inspect"]>().mockResolvedValueOnce(present),
        hasUnknownCreateEffects: vi.fn(async () => true),
    });
    await executeProvisionLifecycle({ ...facts, allowCreate: false }, f.effects);
    expect(f.calls).toEqual(["begin", "record", "defer:create_effect_outcome_unknown"]);
    expect(f.effects.ready).not.toHaveBeenCalled();
});

it("restarts the confirmed original allocation without requesting new admission", async () =>
{
    const f: ReturnType<typeof fixture> = fixture({
        inspect: vi.fn<ProvisionLifecycleEffects["inspect"]>().mockResolvedValue(present),
        admissionOpen: vi.fn(async () => false),
    });
    await executeProvisionLifecycle({...facts,restartExisting:true},f.effects);
    expect(f.calls).toEqual(["begin","create","record","fence","ready","fence","complete-tenant"]);
    expect(f.effects.admissionOpen).not.toHaveBeenCalled();

    const unknown: ReturnType<typeof fixture> = fixture({
        inspect: vi.fn(async () => ({ presence:"unknown", reason:"inventory_incomplete" })),
    });
    await executeProvisionLifecycle({...facts,restartExisting:true},unknown.effects);
    expect(unknown.effects.create).not.toHaveBeenCalled();
});
