import { expect, it, vi } from "vitest";
import type { Inspection, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";
import {
    reconcileRuntimeIntegrity,
    type IntegrityAuditCandidate,
    type IntegrityAuditClaim,
    type IntegrityAuditWrite,
    type RuntimeRecoveryEffects,
} from "@hitchlet/execution-engine";

const candidate: IntegrityAuditCandidate = {
    operationId: "operation-1",
    operationVersion: 4,
};
const claim: IntegrityAuditClaim = {
    operationId: "operation-1",
    allocationId: "allocation-1",
    ticketId: "ticket-1",
    generation: 1,
    ticketVersion: 3,
    token: "audit-token",
    operationVersion: 5,
    controlVersion: 2,
    epoch: 7,
    kind: "ticket",
    integritySnapshot: "receipt-json",
    expectedManifest: [],
    expectedInfrastructureIdentity: { vmId: undefined, guestSystemUuid: undefined, engineId: undefined },
    expectedInfrastructureManifestHash: undefined,
};
const plan: ProvisionPlan = { deadlineMs: 0 } as ProvisionPlan;
const present: Inspection = {
    presence: "present",
    integrity: { state: "healthy" },
    evidence: {
        completeness: "complete",
        runtime: { runtimeIdentityId: "runtime", connectionRevisionId: "connection" },
        identity: {
            installationId: "installation",
            allocationId: "allocation-1",
            generation: 1,
            operationId: "operation-1",
            controlVersion: 2,
            purpose: "tenant",
            runtimeIdentityId: "runtime",
            connectionRevisionId: "connection",
        },
        objects: [],
    },
};

/** Creates an isolated runtime recovery adapter with overrideable observations. */
interface RecoveryFixture
{
    /** Recorded side-effect order. */
    readonly calls: string[];
    /** Runtime recovery adapter used by the coordinator. */
    readonly effects: RuntimeRecoveryEffects;
}

/**
 * Builds runtime recovery effects for serial and inspection scenarios.
 * @param overrides - Replacements for selected effect ports.
 * @returns Call history and configured effect adapter.
 */
function fixture(overrides: Partial<RuntimeRecoveryEffects> = {}): RecoveryFixture
{
    const calls: string[] = [];
    const effects: RuntimeRecoveryEffects = {
        now: () => 100,
        dueCandidates: vi.fn(async () => [candidate]),
        claim: vi.fn(async () => claim),
        plan: vi.fn(async () => plan),
        inspect: vi.fn(async () => present),
        integrityManifest: vi.fn(async () => []),
        manifestHash: vi.fn(() => "manifest-hash"),
        recordTicketAudit: vi.fn(async (_audit: IntegrityAuditClaim) =>
        {
            calls.push("record-ticket");
        }),
        reportResourceLost: vi.fn(async () =>
        {
            calls.push("resource-lost");
        }),
        recordInfrastructureAudit: vi.fn(async () =>
        {
            calls.push("record-infrastructure");
        }),
        ...overrides,
    };
    return { calls, effects };
}

it("reports only successfully claimed audits", async () =>
{
    const second: IntegrityAuditCandidate = { operationId: "operation-2", operationVersion: 8 };
    const f: RecoveryFixture = fixture({
        dueCandidates: vi.fn(async () => [candidate, second]),
        claim: vi.fn(async (item: IntegrityAuditCandidate) => item === candidate ? undefined : claim),
    });
    const worked: number = await reconcileRuntimeIntegrity(f.effects);
    expect(worked).toBe(1);
    expect(f.effects.claim).toHaveBeenCalledTimes(2);
    expect(f.effects.recordTicketAudit).toHaveBeenCalledOnce();
});

it("keeps a slow Docker audit under its original owner while other audits complete", async () =>
{
    vi.useFakeTimers();
    const dockerClaim: IntegrityAuditClaim={...claim,docker:true};
    const other: IntegrityAuditClaim={...claim,operationId:"other"};
    const controller: AbortController = new AbortController();
    const entered: PromiseWithResolvers<AbortSignal> = Promise.withResolvers<AbortSignal>();
    const f: ReturnType<typeof fixture> = fixture({
        stop:controller.signal,
        dueCandidates:vi.fn(async()=>[candidate,{operationId:other.operationId,operationVersion:4}]),
        claim:vi.fn(async item=>item.operationId===candidate.operationId?dockerClaim:other),
        renewDockerAudit:vi.fn(async()=>Date.now()+30_000),
        inspect: vi.fn(async (current: ProvisionPlan): Promise<Inspection> =>
        {
            if (!current.observationClaim)
            {
                return present;
            }
            expect(current.deadlineMs).toBeNull();
            const signal: AbortSignal = current.observationClaim.signal;
            entered.resolve(signal);
            return new Promise<Inspection>((_resolve: (value: Inspection) => void, reject: (reason: unknown) => void) =>
                signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }),
    });
    try
    {
        const work: Promise<number> = reconcileRuntimeIntegrity(f.effects);
        const signal: AbortSignal = await entered.promise;
        await vi.advanceTimersByTimeAsync(21_000);
        expect(signal.aborted).toBe(false);
        expect(f.effects.renewDockerAudit).toHaveBeenCalledTimes(3);
        expect(f.effects.recordTicketAudit).toHaveBeenCalledWith(other,{state:"healthy"});
        expect(f.effects.recordTicketAudit).not.toHaveBeenCalledWith(dockerClaim,expect.anything());
        controller.abort();
        await expect(work).resolves.toBe(2);
        expect(f.effects.recordTicketAudit).toHaveBeenCalledWith(dockerClaim,
            {state:"unknown",reason:"integrity_observation_failed"});
    }
    finally
    {
        controller.abort();
        vi.useRealTimers();
    }
});

it("advances one thousand due audits across one hundred Engines with two-second provider latency", async () =>
{
    vi.useFakeTimers({ now: 0 });
    const candidates: IntegrityAuditCandidate[] = Array.from({ length: 1000 }, (_entry, index: number) =>
        ({ operationId: String(index), operationVersion: 1, runtimeIdentityId: String(index % 100) }));
    const active: Map<string, number> = new Map<string, number>();
    const completedAt: Map<number, number> = new Map<number, number>();
    let peakPerEngine: number = 0;
    const f: RecoveryFixture = fixture({
        now: Date.now,
        dueCandidates: async () => candidates,
        claim: async (item: IntegrityAuditCandidate) =>
            ({ ...claim, operationId: item.operationId, integritySnapshot: item.runtimeIdentityId }),
        inspect: async (observation: ProvisionPlan) =>
        {
            const engine: string = String(observation.integritySnapshot);
            const live: number = (active.get(engine) ?? 0) + 1;
            active.set(engine, live);
            peakPerEngine = Math.max(peakPerEngine, live);
            await new Promise<void>((resolve: () => void) => setTimeout(resolve, 2000));
            active.set(engine, active.get(engine)! - 1);
            return present;
        },
        recordTicketAudit: async () =>
        {
            const at: number = Date.now();
            completedAt.set(at, (completedAt.get(at) ?? 0) + 1);
        },
    });
    try
    {
        const advancing: Promise<number> = reconcileRuntimeIntegrity(f.effects);
        await vi.advanceTimersByTimeAsync(6000);
        expect(await advancing).toBe(1000);
        expect(active.size).toBe(100);
        expect(peakPerEngine).toBe(4);
        expect([...completedAt]).toEqual([[2000, 400], [4000, 400], [6000, 200]]);
    }
    finally
    {
        vi.useRealTimers();
    }
});

it("finishes later batches before surfacing an earlier claim failure", async () =>
{
    const candidates: IntegrityAuditCandidate[] = Array.from({ length: 8 }, (_value, index: number) =>
        ({ operationId: `due-${index}`, operationVersion: index }));
    const failure: Error = new Error("the first independent claim failed");
    const f: RecoveryFixture = fixture({
        dueCandidates: async () => candidates,
        claim: vi.fn(async (item: IntegrityAuditCandidate) =>
        {
            if (item === candidates[0])
            {
                throw failure;
            }
            return { ...claim, operationId: item.operationId };
        }),
    });
    await expect(reconcileRuntimeIntegrity(f.effects, {
        capacity: 4,
        run: <T>(observe: () => Promise<T>): Promise<T> => observe(),
    })).rejects.toBe(failure);
    expect(f.effects.claim).toHaveBeenCalledTimes(8);
    expect(f.effects.recordTicketAudit).toHaveBeenCalledTimes(7);
});

it("does not hold back another audit while a native observation is unresolved", async () =>
{
    const second: IntegrityAuditCandidate = { operationId: "operation-2", operationVersion: 8 };
    const other: IntegrityAuditClaim = { ...claim, operationId: second.operationId, allocationId: "allocation-2", token: "audit-other", generation: 2, integritySnapshot: "other-receipt" };
    const slow: PromiseWithResolvers<Inspection> = Promise.withResolvers<Inspection>();
    const fast: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const pending: Inspection = { presence: "unknown", reason: "runtime_unavailable" };
    const f: RecoveryFixture = fixture({
        dueCandidates: async () => [candidate, second],
        claim: async (item: IntegrityAuditCandidate) => item === candidate ? claim : other,
        inspect: async (observationPlan: ProvisionPlan) => observationPlan.integritySnapshot === claim.integritySnapshot
            ? slow.promise : pending,
        recordTicketAudit: vi.fn(async (audit: IntegrityAuditClaim) =>
        {
            if (audit === other)
            {
                fast.resolve();
            }
        }),
    });
    const run: Promise<number> = reconcileRuntimeIntegrity(f.effects, {
        capacity: 2,
        run: <T>(observe: () => Promise<T>): Promise<T> => observe(),
    });
    try
    {
        await fast.promise;
        expect(f.effects.recordTicketAudit).toHaveBeenCalledTimes(1);
        expect(f.effects.reportResourceLost).not.toHaveBeenCalled();
        slow.resolve(pending);
        await expect(run).resolves.toBe(2);
    }
    finally
    {
        slow.resolve(pending);
    }
});

it("fills a freed integrity slot before an earlier observation finishes", async () =>
{
    const items: IntegrityAuditCandidate[] = [candidate, { operationId: "operation-2", operationVersion: 8 }, { operationId: "operation-3", operationVersion: 8 }];
    const slow: PromiseWithResolvers<Inspection> = Promise.withResolvers<Inspection>();
    const third: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const unknown: Inspection = { presence: "unknown", reason: "runtime_unavailable" };
    const f: RecoveryFixture = fixture({
        dueCandidates: async () => items,
        claim: async (item: IntegrityAuditCandidate) => ({ ...claim, operationId: item.operationId, integritySnapshot: item.operationId }),
        inspect: async (observationPlan: ProvisionPlan) => observationPlan.integritySnapshot === candidate.operationId
            ? slow.promise : unknown,
        recordTicketAudit: vi.fn(async (audit: IntegrityAuditClaim) =>
        {
            if (audit.operationId === items[2]!.operationId)
            {
                third.resolve();
            }
        }),
    });
    const run: Promise<number> = reconcileRuntimeIntegrity(f.effects, {
        capacity: 2,
        run: <T>(observe: () => Promise<T>): Promise<T> => observe(),
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try
    {
        const timeout: Promise<never> = new Promise<never>((_resolve: (value: PromiseLike<never>) => void, reject: (reason?: unknown) => void) =>
        {
            deadline = setTimeout(() => reject(new Error("free audit slot did not advance the next claim")), 1000);
        });
        await Promise.race([third.promise, timeout]);
        expect(f.effects.recordTicketAudit).toHaveBeenCalledTimes(2);
    }
    finally
    {
        clearTimeout(deadline);
        slow.resolve(unknown);
        await expect(run).resolves.toBe(3);
    }
});

it("uses a bounded observation plan and records provider uncertainty", async () =>
{
    const unknown: Inspection = { presence: "unknown", reason: "runtime_identity_mismatch" };
    const f: RecoveryFixture = fixture({
        inspect: vi.fn(async (observationPlan: ProvisionPlan) =>
        {
            expect(observationPlan.deadlineMs).toBe(15_100);
            expect(observationPlan.executionPhase).toBe("observe");
            expect(observationPlan.integritySnapshot).toBe("receipt-json");
            return unknown;
        }),
    });
    await reconcileRuntimeIntegrity(f.effects);
    expect(f.effects.recordTicketAudit).toHaveBeenCalledWith(claim, {
        state: "unknown",
        reason: "runtime_identity_mismatch",
    });
});

it("sends confirmed manifest drift to the existing resource-loss path once", async () =>
{
    const orphan: OwnedResource = {
        id: "orphan",
        kind: "vm",
        ownership: "owned",
        identity: {
            installationId: "installation",
            allocationId: "allocation-1",
            generation: 1,
            operationId: "operation-1",
            controlVersion: 2,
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
    const f: RecoveryFixture = fixture({
        inspect: vi.fn(async () => ({
            ...present,
            evidence: { ...present.evidence, objects: [orphan] },
        })),
    });
    await reconcileRuntimeIntegrity(f.effects);
    expect(f.effects.reportResourceLost).toHaveBeenCalledWith(
        claim,
        "RESOURCE_MANIFEST_DRIFT; ownedOrphans=vm:orphan",
    );
    expect(f.effects.recordTicketAudit).not.toHaveBeenCalled();
});

it.each(["healthy audit", "lost-resource decision"])("surfaces a failed %s write without recording false uncertainty", async (scenario: string) =>
{
    const second: IntegrityAuditCandidate = { operationId: "operation-2", operationVersion: 8 };
    const other: IntegrityAuditClaim = { ...claim, operationId: second.operationId, integritySnapshot: "other" };
    const failure: Error = new Error("integrity decision failed to commit");
    const failedWrite: RuntimeRecoveryEffects["recordTicketAudit"] = async (audit: IntegrityAuditClaim, result: IntegrityAuditWrite) =>
    {
        if (audit === claim && result.state === "healthy")
        {
            throw failure;
        }
    };
    const f: RecoveryFixture = fixture({
        dueCandidates: async () => [candidate, second],
        claim: async (item: IntegrityAuditCandidate) => item === candidate ? claim : other,
        inspect: async (check: ProvisionPlan): Promise<Inspection> => scenario === "lost-resource decision" && check.integritySnapshot === claim.integritySnapshot
            ? { presence: "absent", evidence: present.evidence }
            : present,
        recordTicketAudit: vi.fn(failedWrite),
        reportResourceLost: vi.fn(async (): Promise<void> =>
        {
            throw failure;
        }),
    });
    await expect(reconcileRuntimeIntegrity(f.effects)).rejects.toBe(failure);
    expect(f.effects.recordTicketAudit).toHaveBeenCalledWith(other, { state: "healthy" });
    if (scenario === "healthy audit")
    {
        expect(f.effects.recordTicketAudit).toHaveBeenCalledTimes(2);
        expect(f.effects.reportResourceLost).not.toHaveBeenCalled();
    }
    else
    {
        expect(f.effects.recordTicketAudit).toHaveBeenCalledOnce();
        expect(f.effects.reportResourceLost).toHaveBeenCalledOnce();
    }
});

it("records the exact infrastructure guest observation from its saved identity", async () =>
{
    const infrastructureClaim: IntegrityAuditClaim = {
        ...claim,
        kind: "infrastructure",
        expectedInfrastructureIdentity: {
            vmId: "vm-1",
            guestSystemUuid: "uuid-1",
            engineId: "engine-1",
        },
        expectedInfrastructureManifestHash: "manifest-hash",
    };
    const infrastructure: Inspection = {
        ...present,
        infrastructure: { vmId: "vm-1", guestSystemUuid: "uuid-1", engineId: "engine-1" },
    };
    const f: RecoveryFixture = fixture({
        claim: vi.fn(async () => infrastructureClaim),
        inspect: vi.fn(async () => infrastructure),
    });
    await reconcileRuntimeIntegrity(f.effects);
    expect(f.effects.recordInfrastructureAudit).toHaveBeenCalledWith(infrastructureClaim, {
        observed: "running",
        diagnostic: null,
    });
    expect(f.effects.recordTicketAudit).not.toHaveBeenCalled();
});
