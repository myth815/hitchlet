import { expect, it, vi } from "vitest";
import {
    AllocationCreateCalls,
    OperationRecovery,
    executeAllocationAttempt,
} from "@hitchlet/execution-engine";
import { recoverExhaustedProvision, withOperationClaim } from "../src/operation-attempt.js";
import type { Inspection, OwnedResource } from "@hitchlet/execution-contract";
import type { AllocationAttempt, AllocationAttemptEffects, ExhaustedProvisionEffects } from "../src/operation-attempt.js";

const attempt: AllocationAttempt = {
    allocationKey: "installation:allocation",
    provision: true,
    desiredPresent: true,
    attemptCount: 5,
    requiresCreateJournal: true,
    createAttemptLimit: 5,
};

/**
 * Supplies one isolated claim and its bound operations.
 * @param journal - Whether the claim can be reconciled through the journal.
 * @returns Effects whose calls can be asserted without a database or provider.
 */
function effectsFor(journal: boolean): AllocationAttemptEffects
{
    return {
        hasCreateJournal: (): boolean => journal,
        renew: vi.fn<AllocationAttemptEffects["renew"]>(),
        provision: vi.fn<AllocationAttemptEffects["provision"]>(),
        inspectExhaustedProvision: vi.fn<AllocationAttemptEffects["inspectExhaustedProvision"]>(),
        cleanup: vi.fn<AllocationAttemptEffects["cleanup"]>(),
        defer: vi.fn<AllocationAttemptEffects["defer"]>(),
        classifyFailure: vi.fn<AllocationAttemptEffects["classifyFailure"]>(),
        terminateValidation: vi.fn<AllocationAttemptEffects["terminateValidation"]>(),
    };
}

it("reconciles a Portainer journal beyond the attempt budget and inspects other exhausted providers", async () =>
{
    const calls: AllocationCreateCalls = new AllocationCreateCalls();
    const docker: AllocationAttemptEffects = effectsFor(true);
    const hyperv: AllocationAttemptEffects = effectsFor(true);
    await executeAllocationAttempt(calls, { ...attempt, createAttemptLimit: null }, docker);
    await executeAllocationAttempt(calls, attempt, hyperv);

    expect(docker.renew).toHaveBeenCalledTimes(1);
    expect(docker.provision).toHaveBeenCalledTimes(1);
    expect(docker.inspectExhaustedProvision).not.toHaveBeenCalled();
    expect(hyperv.renew).toHaveBeenCalledTimes(1);
    expect(hyperv.inspectExhaustedProvision).toHaveBeenCalledTimes(1);
    expect(hyperv.provision).not.toHaveBeenCalled();
    expect(calls.has(attempt.allocationKey)).toBe(false);
});

it("defers cleanup during an active create and forbids replay without a create journal", async () =>
{
    const calls: AllocationCreateCalls = new AllocationCreateCalls();
    const docker: AllocationAttemptEffects = effectsFor(false);
    calls.enter(attempt.allocationKey);
    await executeAllocationAttempt(calls, { ...attempt, provision: false }, docker);
    expect(docker.cleanup).not.toHaveBeenCalled();
    expect(docker.defer).toHaveBeenLastCalledWith("create_call_in_flight");

    calls.leave(attempt.allocationKey);
    await executeAllocationAttempt(calls, { ...attempt, createAttemptLimit: null }, docker);
    expect(docker.defer).toHaveBeenLastCalledWith("untracked_create_outcome_unknown");
    expect(docker.provision).not.toHaveBeenCalled();
    expect(calls.has(attempt.allocationKey)).toBe(false);
});

it("reuses verified objects after exhaustion only when create effects are resolved", async () =>
    {
    const resource: OwnedResource = {
        id: "vm-1",
        kind: "vm",
        ownership: "owned",
        identity: {
            installationId: "installation",
            allocationId: "allocation",
            generation: 1,
            operationId: "operation",
            controlVersion: 1,
            purpose: "tenant",
            runtimeIdentityId: "runtime",
            connectionRevisionId: "connection",
        },
        contractHash: "contract",
        evidence: {
            artifactDigest: "artifact",
            resourcesHash: "resources",
            networkHash: "network",
            mountsHash: "mounts",
            accessProtocol: "none",
        },
    };
    const inspection: Inspection = {
        presence: "present",
        evidence: {
            completeness: "complete",
            runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
            identity: resource.identity,
            objects: [resource],
        },
    };
    const effects: ExhaustedProvisionEffects = {
        inspect: vi.fn(async () => inspection),
        recordObserved: vi.fn(async () => undefined),
        hasUnknownCreateEffects: vi.fn(async () => false),
        provisionObserved: vi.fn(async () => undefined),
        terminateValidation: vi.fn(async () => undefined),
        defer: vi.fn(async () => undefined),
    };
    await recoverExhaustedProvision("other", effects);
    expect(effects.recordObserved).toHaveBeenCalledWith([resource]);
    expect(effects.provisionObserved).toHaveBeenCalledOnce();
    expect(effects.defer).not.toHaveBeenCalled();
});

it("defers unresolved exhausted validation after terminating its validation record", async () =>
    {
    const effects: ExhaustedProvisionEffects = {
        inspect: vi.fn(async (): Promise<Inspection> => ({ presence: "absent", evidence: {
            completeness: "complete",
            runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
            identity: {
                installationId: "installation", allocationId: "allocation", generation: 1,
                operationId: "operation", controlVersion: 1, purpose: "validation",
                runtimeIdentityId: "runtime", connectionRevisionId: "connection",
            },
        } })),
        recordObserved: vi.fn(async () => undefined),
        hasUnknownCreateEffects: vi.fn(async () => true),
        provisionObserved: vi.fn(async () => undefined),
        terminateValidation: vi.fn(async () => undefined),
        defer: vi.fn(async () => undefined),
    };
    await recoverExhaustedProvision("validation", effects);
    expect(effects.terminateValidation).toHaveBeenCalledOnce();
    expect(effects.defer).toHaveBeenCalledWith("validation_execution_failed");
    expect(effects.provisionObserved).not.toHaveBeenCalled();
});

it("keeps a slow operation alive while its owner renews and cancels it when the claim is lost", async () =>
{
    vi.useFakeTimers();
    try
    {
        const lost: Error = new Error("Operation claim was lost");
        const renew: ReturnType<typeof vi.fn<() => Promise<void>>> = vi.fn(async () => undefined);
        let signal: AbortSignal | undefined;
        const work: Promise<unknown> = withOperationClaim(renew, async (active: AbortSignal) =>
        {
            signal = active;
            await new Promise<void>((resolve: () => void) => active.addEventListener("abort", () => resolve(), { once: true }));
            return active.reason;
        });

        await vi.advanceTimersByTimeAsync(32_000);
        expect(renew).toHaveBeenCalledTimes(4);
        expect(signal?.aborted).toBe(false);

        renew.mockRejectedValueOnce(lost);
        await vi.advanceTimersByTimeAsync(8_000);
        await expect(work).resolves.toBe(lost);
        expect(signal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    }
    finally
    {
        vi.useRealTimers();
    }
});

it("uses the frozen VM provision deadline after the former retry cutoff", () =>
{
    expect(OperationRecovery.defer(6, 20_000, "operation_not_ready", undefined, 300_000)).toEqual({
        state: "unknown",
        nextCheckAtMs: 22_000,
        diagnostic: "operation_not_ready",
        readinessPending: false,
    });
    expect(OperationRecovery.defer(6, 299_500, "operation_not_ready", undefined, 300_000).nextCheckAtMs)
        .toBe(300_000);
    expect(OperationRecovery.defer(6, 300_000, "operation_not_ready").state).toBe("failed");
});
