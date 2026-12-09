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

it("claims due audits serially and reports only successfully claimed work", async () =>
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
