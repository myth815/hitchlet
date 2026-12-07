import { describe, expect, it } from "vitest";
import {
    PowerPolicySchema,
    PowerExecutionSchema,
    type PowerExecution,
    type PowerInstallationMachine,
} from "@hitchlet/contracts/admin";
import {
    bindingHash,
    powerConditionKey,
    PowerExecutionLifecycle,
    type PowerExecutionTransition,
    type PowerContext,
} from "@hitchlet/maintenance";

/**
  * Creates a snapshot for comparing power eligibility keys.
  *
  * @returns A fresh decision input with a deterministic Node.
  */
function powerContext(): PowerContext
{
    const machineId: string = "00000000-0000-4000-8000-000000000001";
    return {
        machineId,
        machineVersion: 1,
        machineEpoch: 1,
        controllerEpoch: 1,
        policyVersion: 1,
        policy: PowerPolicySchema.parse({}),
        binding: null,
        capabilities: {
            sleep: "unverified",
            normalShutdown: "unverified",
            wakeFromSleep: "unverified",
            coldBoot: "unverified",
            wolWhilePossiblyOn: "unverified",
            wakeRouteRef: null,
            verificationReportIds: [],
        },
        admission: {
            machineId,
            source: "local",
            admission: "enabled",
            power: "on",
            policy: null,
            pools: [],
            allocations: [],
            claims: [],
            nodes: [
                {
                    id: "node",
                    name: "Node",
                    poolId: "pool",
                    admission: "enabled",
                    observedHealth: "healthy",
                    observedAtMs: 1,
                    manualInventory: false,
                    capabilityExpiresAtMs: null,
                },
            ],
            holds: [],
            observation: null,
        },
        operations: [],
        allocations: [],
    };
}

describe("power policy hashes", () =>
{
    it("preserves the persisted SHA-256 binding digest", () =>
    {
        const binding: PowerInstallationMachine = {
            machineId: "00000000-0000-4000-8000-000000000001",
            agentId: "00000000-0000-4000-8000-000000000002",
            enabled: true,
            automatic: false,
            idleSeconds: 1800,
            guardHash: "a".repeat(64),
            executorHash: "b".repeat(64),
            route: {
                id: "00000000-0000-4000-8000-000000000003",
                kind: "local_lan",
                interfaceAddress: "192.0.2.1",
                broadcastAddress: "192.0.2.255",
                macAddress: "00:11:22:33:44:55",
            },
        };

        expect(bindingHash(binding)).toBe(
            "ea08ba9c815b733eecc9ff76baec645e1c7136975bee734c0b74d3d2600f90ab",
        );
    });

    it("excludes sampling time and includes changes that invalidate idle conditions", () =>
    {
        const before: PowerContext = powerContext();
        const refreshed: PowerContext = powerContext();
        refreshed.admission.nodes[0]!.observedAtMs = 5000;

        expect(powerConditionKey(refreshed)).toBe(powerConditionKey(before));

        refreshed.admission.nodes[0]!.observedHealth = "unknown";
        expect(powerConditionKey(refreshed)).not.toBe(powerConditionKey(before));
    });
});

describe("power execution lifecycle", () =>
    {
        it("keeps cancellation decisions in the domain and emits machine effects", () =>
            {
                const lifecycle: PowerExecutionLifecycle = new PowerExecutionLifecycle();
                const execution: PowerExecution = PowerExecutionSchema.parse({
                    id: "00000000-0000-4000-8000-000000000010",
                    machineId: "00000000-0000-4000-8000-000000000001",
                    agentId: "00000000-0000-4000-8000-000000000002",
                    version: 4,
                    qualification: false,
                    bindingHash: "binding",
                    guardHash: "guard",
                    executorHash: "b".repeat(64),
                    phase: "shutdown_requested",
                    machineEpoch: 3,
                    controllerEpoch: 2,
                    machineVersion: 7,
                    bootId: "00000000-0000-4000-8000-000000000003",
                    conditionKey: "condition",
                    idleSinceMs: null,
                    lastEvaluationAtMs: 100,
                    token: "00000000-0000-4000-8000-000000000004",
                    tokenExpiresAtMs: 200,
                    cancelRequestedAtMs: null,
                    resumeWakeOnDemand: false,
                    acceptedAtMs: 150,
                    acceptedReceiptId: "00000000-0000-4000-8000-000000000005",
                    observedPower: "unknown",
                    onlineWolAtMs: null,
                    recoveredBootId: null,
                    wakeAttempts: 0,
                    nextWakeAtMs: null,
                    deadlineMs: 500,
                    reasons: [],
                    createdAtMs: 100,
                    updatedAtMs: 100,
                });
                const cancelled: PowerExecutionTransition = lifecycle.cancel({
                    execution,
                    now: 250,
                    reason: "new demand",
                    resumeWakeOnDemand: true,
                    restoreMachine: true,
                });

                expect(cancelled.execution.phase).toBe("cancel_pending");
                expect(cancelled.execution.resumeWakeOnDemand).toBe(true);
                expect(cancelled.execution.token).toBeNull();
                expect(cancelled.effects).toEqual([]);

                const confirmed: PowerExecutionTransition = lifecycle.finishCancellation(cancelled.execution, 300, true);
                expect(confirmed.execution.phase).toBe("cancelled");
                expect(confirmed.execution.acceptedReceiptId).toBe(execution.acceptedReceiptId);
                expect(confirmed.execution.observedPower).toBe("on");
                expect(confirmed.effects).toEqual([
                    {
                        type: "machine.patch",
                        patch: {
                            admission: "enabled",
                            desiredPower: "unchanged",
                            observedPower: "on",
                            lifecycle: "idle",
                            incrementMachineEpoch: true,
                            incrementVersion: true,
                        },
                    },
                ]);
                const waking: PowerExecution = {
                    ...execution,
                    phase: "waking",
                    wakeAttempts: 0,
                    nextWakeAtMs: null,
                };
                const retry: PowerExecutionTransition | undefined = lifecycle.reserveWakeAttempt(waking, 250);
                expect(retry?.execution.wakeAttempts).toBe(1);
                expect(retry?.execution.nextWakeAtMs).toBe(30250);
                expect(lifecycle.reserveWakeAttempt({
                    ...waking,
                    wakeAttempts: 3,
                }, 500)).toBeUndefined();
                expect(lifecycle.shouldStartAutomatic({
                    enabled: true,
                    automatic: true,
                    verified: true,
                    executions: [confirmed.execution],
                })).toBe(true);
                expect(lifecycle.shouldStartAutomatic({
                    enabled: true,
                    automatic: true,
                    verified: true,
                    executions: [waking],
                })).toBe(false);
                expect(lifecycle.markManual(execution, 500, "deadline", true).execution.phase).toBe("manual");
                expect(lifecycle.expectOff(execution, 500).execution.phase).toBe("off_expected");
                expect(lifecycle.canExpectOff(execution, 90_150, 120_150)).toBe(false);
                expect(lifecycle.canExpectOff(execution, 90_149, 120_150)).toBe(true);
                const idle: PowerExecution = {
                    ...execution,
                    phase: "idle",
                    idleSinceMs: 100,
                    lastEvaluationAtMs: 20_000,
                };
                const continuous: PowerExecutionTransition = lifecycle.observeIdle({
                    current: idle,
                    now: 50_000,
                    writeAtMs: 50_000,
                    reasons: [],
                    conditionKey: idle.conditionKey,
                    hostReceivedAtMs: 50_000,
                    idleSeconds: 30,
                });
                expect(continuous.execution.phase).toBe("draining");
                expect(continuous.execution.idleSinceMs).toBe(100);
                const gap: PowerExecutionTransition = lifecycle.observeIdle({
                    current: idle,
                    now: 50_001,
                    writeAtMs: 50_002,
                    reasons: [],
                    conditionKey: idle.conditionKey,
                    hostReceivedAtMs: 50_001,
                    idleSeconds: 30,
                });
                expect(gap.execution.phase).toBe("idle");
                expect(gap.execution.idleSinceMs).toBe(50_001);
                expect(gap.execution.updatedAtMs).toBe(50_002);
                expect(lifecycle.markReady(execution, 500, "00000000-0000-4000-8000-000000000006").execution.recoveredBootId).toBe("00000000-0000-4000-8000-000000000006");
                expect(lifecycle.beginDrain(execution, 500).effects.map((effect) => effect.type)).toEqual([
                    "machine.begin-drain",
                    "agent-command.enqueue-shutdown",
                ]);
                expect(lifecycle.requestWake(execution, 500, 1000).execution.deadlineMs).toBe(500);
                expect(lifecycle.markCommitting(execution, 500, "00000000-0000-4000-8000-000000000007").execution.phase).toBe("committing");
                expect(lifecycle.acceptShutdown(execution, {
                    now: 500,
                    receiptId: "00000000-0000-4000-8000-000000000008",
                    agentBootId: "00000000-0000-4000-8000-000000000009",
                    observedAtMs: 500,
                    receivedAtMs: 500,
                }).execution.phase).toBe("shutdown_requested");
            },
        );
    },
);
