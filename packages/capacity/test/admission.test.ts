import { describe, expect, it } from "vitest";
import {
  evaluateMachineAdmission,
  isNodeObservationFresh,
  hasValidUnmanagedComputeConsent,
  machinePolicyUpdateReasons,
  type MachineAdmissionContext,
} from "@hitchlet/capacity";

const now = Date.parse("2026-12-06T00:00:00Z");
const capacity = { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 4096 };
const reserve = { cpuMillis: 500, memoryMiB: 1024, scratchMiB: 0 };
const unattended = { cpuMillis: 3500, memoryMiB: 7168, scratchMiB: 4096 };
const attended = { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 4096 };
const request = { cpuMillis: 3000, memoryMiB: 2048, scratchMiB: 0 };

/**
 * Creates a healthy observed Node in a shared Machine.
 *
 * @returns An independent admission snapshot for one test.
 */
function sharedMachine(): MachineAdmissionContext {
  return {
    machineId: "m",
    source: "local",
    admission: "enabled",
    power: "on",
    policy: {
      blockShutdownForAnyInteractiveSession: true,
      blockShutdownOnUnknownPresence: true,
      maximumObservationAgeSeconds: 30,
      admissionDuringInteraction: "within_reserved_budget",
      humanReserved: { cpuMillis: 1500, memoryMiB: 3072, scratchMiB: 0 },
      systemReserve: reserve,
      unattendedMaximum: unattended,
      attendedMaximum: attended,
      cpuPressureLimitPercent: 80,
      memoryPressureLimitPercent: 80,
    },
    pools: [{ id: "root", parentAllocationId: null, capacity, reserve }],
    allocations: [],
    claims: [],
    nodes: [
      {
        id: "n",
        name: "Node",
        poolId: "root",
        admission: "enabled",
        observedHealth: "healthy",
        observedAtMs: now,
        manualInventory: false,
        capabilityExpiresAtMs: now + 600_000,
      },
    ],
    holds: [],
    observation: {
      authenticated: true,
      revoked: false,
      receivedAtMs: now,
      snapshot: {
        machineId: "m",
        agentId: "agent",
        bootId: "boot",
        sequence: 1,
        observedAt: new Date(now).toISOString(),
        probeStatus: "complete",
        sessionsComplete: true,
        sessions: [],
        activeInteraction: false,
        resources: {
          cpuPercent: 20,
          memoryUsedBytes: 500,
          memoryTotalBytes: 1000,
          memoryAvailableBytes: 800,
          memoryAvailableTotalBytes: 1000,
          memoryAvailablePercent: 80,
          memoryPressurePercent: 20,
          memoryPressureSource: "linux_memavailable",
        },
        unmanagedActivityHold: false,
        errorCodes: [],
      },
    },
  };
}

describe("Node and shared Machine admission", () => {
  it("keeps physical-root and unreleased-claim policy in Capacity", () => {
    const policy = {
      blockShutdownForAnyInteractiveSession: true,
      blockShutdownOnUnknownPresence: true,
      maximumObservationAgeSeconds: 30,
      admissionDuringInteraction: "within_reserved_budget" as const,
      humanReserved: { cpuMillis: 250, memoryMiB: 256, scratchMiB: 0 },
      systemReserve: reserve,
      unattendedMaximum: unattended,
      attendedMaximum: attended,
      cpuPressureLimitPercent: 80,
      memoryPressureLimitPercent: 80,
      unmanagedComputeConsentUntilMs: now + 30_000,
    };
    expect(
      machinePolicyUpdateReasons({
        pools: [{ id: "root", parentAllocationId: null, capacity, reserve }],
        claims: [],
        policy,
      }),
    ).toEqual([]);
    expect(
      machinePolicyUpdateReasons({
        pools: [
          { id: "root", parentAllocationId: null, capacity, reserve },
          { id: "second-root", parentAllocationId: null, capacity, reserve },
        ],
        claims: [],
        policy,
      }),
    ).toContain("One physical root pool and valid policy are required");
    expect(
      machinePolicyUpdateReasons({
        pools: [{ id: "root", parentAllocationId: null, capacity, reserve }],
        claims: [
          {
            poolId: "root",
            state: "held",
            resources: { cpuMillis: 3600, memoryMiB: 7000, scratchMiB: 4000 },
          },
        ],
        policy,
      }),
    ).toContain("Reserve cpuMillis conflicts with unreleased physical claims");
  });

  it("accepts unmanaged-compute consent only when absent or within one hour", () => {
    const policy = sharedMachine().policy!;
    expect(hasValidUnmanagedComputeConsent(policy, now)).toBe(true);
    expect(
      hasValidUnmanagedComputeConsent(
        { ...policy, unmanagedComputeConsentUntilMs: now + 3_600_001 },
        now,
      ),
    ).toBe(false);
  });

  it("expires the Node observation at exactly two minutes and rejects future or invalid timestamps", () => {
    expect(isNodeObservationFresh(now - 119_999, now)).toBe(true);
    expect(isNodeObservationFresh(now - 120_000, now)).toBe(false);
    expect(isNodeObservationFresh(now + 1, now)).toBe(false);
    expect(isNodeObservationFresh(now - 0.5, now)).toBe(false);
    expect(isNodeObservationFresh(null, now)).toBe(false);
  });

  it("withdraws the unattended budget when Host evidence expires ahead of the Node", () => {
    const machine = sharedMachine();
    const whileFresh = evaluateMachineAdmission(
      machine,
      now + 30_000,
      "n",
      request,
    );
    expect(whileFresh.allowed).toBe(true);
    expect(whileFresh.hostObservation.humanPresence).toBe("absent");
    expect(whileFresh.ceiling).toEqual(unattended);

    const whileStale = evaluateMachineAdmission(
      machine,
      now + 30_001,
      "n",
      request,
    );
    expect(whileStale.allowed).toBe(false);
    expect(whileStale.hostObservation.state).toBe("stale");
    expect(whileStale.hostObservation.humanPresence).toBe("unknown");
    expect(whileStale.reasonCodes).toContain("host_observation_stale");
    expect(whileStale.ceiling).toEqual(attended);
  });

  it("blocks observed-host admission when fresh evidence leaves human presence unknown", () => {
    const machine = sharedMachine();
    const snapshot = machine.observation!.snapshot;
    snapshot.sessionsComplete = false;
    snapshot.activeInteraction = "unknown";

    const result = evaluateMachineAdmission(machine, now, "n");
    expect(result.allowed).toBe(false);
    expect(result.hostObservation.state).toBe("fresh");
    expect(result.hostObservation.humanPresence).toBe("unknown");
    expect(result.reasonCodes).toContain("human_presence_unknown");
  });
});
