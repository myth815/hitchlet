import { describe, expect, it } from "vitest";
import {
    PowerPolicySchema,
    type PowerInstallationMachine,
} from "@hitchlet/contracts/admin";
import {
    bindingHash,
    powerConditionKey,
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
