import { expect, it } from "vitest";
import {
    RecoveryApprovalPolicy,
    type QuarantinedNodeFacts,
    type RecoveryIsolationFacts,
    type RestoredAllocationFacts,
} from "../src/index.js";

/**
 * Creates restored allocation facts for approval policy tests.
 * @param overrides - Facts replaced for a specific case.
 * @returns Complete restored allocation facts.
 */
function allocation(
    overrides: Partial<RestoredAllocationFacts> = {},
): RestoredAllocationFacts
{
    return {
        id: "allocation",
        purpose: "tenant",
        nodeId: "node",
        observedState: "running",
        phase: "ready",
        leaseState: "active",
        expiresAtMs: 20_000,
        integrity: { observedAtMs: 10_000, state: "healthy" },
        controllerEpoch: 7,
        admission: "enabled",
        controlVersion: 2,
        operationControlVersion: 2,
        ...overrides,
    };
}

const isolation: RecoveryIsolationFacts = {
    restoredAllocationIds: [],
    restoredRuntimeNodeIds: [],
};

it("approves healthy restored allocations only with fresh matching integrity and epoch", () =>
{
    const policy: RecoveryApprovalPolicy = new RecoveryApprovalPolicy();
    const decision: ReturnType<RecoveryApprovalPolicy["approveAllocation"]> = policy.approveAllocation(
        allocation(),
        { restoredAtMs: 9_000, now: 12_000, controllerEpoch: 7, isolation },
    );
    expect(decision).toEqual({ validBeforeMs: 20_000 });
    expect(
        policy.approveAllocation(allocation(), {
            restoredAtMs: 9_000,
            now: 12_000,
            controllerEpoch: 8,
            isolation,
        }),
    ).toBeUndefined();
    expect(
        policy.approveAllocation(
            allocation({ integrity: { observedAtMs: 8_000, state: "healthy" } }),
            { restoredAtMs: 9_000, now: 12_000, controllerEpoch: 7, isolation },
        ),
    ).toBeUndefined();
    expect(
        policy.approveAllocation(
            allocation({ operationControlVersion: 1 }),
            { restoredAtMs: 9_000, now: 12_000, controllerEpoch: 7, isolation },
        ),
    ).toBeUndefined();
});

it("keeps restored internal validation quarantined without a lease deadline", () =>
{
    const policy: RecoveryApprovalPolicy = new RecoveryApprovalPolicy();
    const facts: RestoredAllocationFacts = allocation({
        purpose: "validation",
        observedState: "unknown",
        phase: null,
        leaseState: null,
        expiresAtMs: null,
        integrity: null,
        admission: "disabled",
    });
    expect(
        policy.approveAllocation(facts, {
            restoredAtMs: 9_000,
            now: 12_000,
            controllerEpoch: 7,
            isolation: {
                restoredAllocationIds: ["allocation"],
                restoredRuntimeNodeIds: ["node"],
            },
        }),
    ).toEqual({ validBeforeMs: null });
});

it("requires every quarantined node to remain disabled", () =>
{
    const policy: RecoveryApprovalPolicy = new RecoveryApprovalPolicy();
    const disabled: QuarantinedNodeFacts = {
        nodeId: "node",
        admission: "disabled",
    };
    expect(policy.keepsQuarantinedNodesDisabled([disabled])).toBe(true);
    expect(policy.keepsQuarantinedNodesDisabled([
        disabled,
        { nodeId: "other", admission: "enabled" },
    ])).toBe(false);
    expect(policy.keepsQuarantinedNodesDisabled([
        { nodeId: "missing", admission: null },
    ])).toBe(false);
});
