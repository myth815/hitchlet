import { expect, it, vi } from "vitest";
import type { Inspection, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";
import {
    reconcileRuntimeIntegrity,
    type IntegrityAuditCandidate,
    type IntegrityAuditClaim,
    type RuntimeRecoveryEffects,
} from "../src/runtime-recovery.js";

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
    const controller=new AbortController();
    const entered=Promise.withResolvers<AbortSignal>();
    const f=fixture({
        stop:controller.signal,
        dueCandidates:vi.fn(async()=>[candidate,{operationId:other.operationId,operationVersion:4}]),
        claim:vi.fn(async item=>item.operationId===candidate.operationId?dockerClaim:other),
        renewDockerAudit:vi.fn(async()=>Date.now()+30_000),
        inspect:vi.fn(async current=>
        {
            if (!current.observationClaim) return present;
            expect(current.deadlineMs).toBeNull();
            const {signal}=current.observationClaim;
            entered.resolve(signal);
            return new Promise<Inspection>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
        }),
    });
    try
    {
        const work=reconcileRuntimeIntegrity(f.effects);
        const signal=await entered.promise;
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
