import { describe, expect, it } from "vitest";
import {
  evaluateMachineAdmission,
  isNodeObservationFresh,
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
    usageMode: "shared",
    devicePresence: "absent",
    budget: { maximum: unattended, attendedMaximum: attended },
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
        capabilityExpiresAtMs: now + 600_000,
      },
    ],
    holds: [],
  };
}

describe("Node and shared Machine admission", () => {
  it("charges a leased backing VM to the root and the container to its child pool", () => {
    const machine: MachineAdmissionContext = sharedMachine();
    const backing = { cpuMillis: 2_000, memoryMiB: 4_096, scratchMiB: 2_048 };
    const workload = { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 };
    const parent = {
      id: "leased-platform-vm",
      nodeId: "n",
      purpose: "tenant",
      backsChildPools: true,
      childAdmissionUntilMs: now + 5000,
      environmentKind: "vm",
      desiredState: "present",
      observedState: "running",
      cleanupStatus: "running",
    };
    const childPool = {
      id: "child",
      parentAllocationId: parent.id,
      capacity: backing,
      reserve,
    };
    const child = {
      ...machine.nodes[0]!,
      id: "docker",
      poolId: childPool.id,
    };
    const state: MachineAdmissionContext = {
      ...machine,
      pools: [...machine.pools, childPool],
      nodes: [...machine.nodes, child],
      allocations: [
        parent,
        {
          ...parent,
          id: "container",
          nodeId: child.id,
          backsChildPools: false,
        },
      ],
      claims: [
        {
          id: "vm",
          allocationId: parent.id,
          poolId: "root",
          resources: backing,
          state: "committed",
        },
        {
          id: "work",
          allocationId: "container",
          poolId: childPool.id,
          resources: workload,
          state: "committed",
        },
      ],
    };
    expect(
      evaluateMachineAdmission(state, now, child.id, workload),
    ).toMatchObject({
      allowed: true,
      physicalUsage: backing,
      workloadUsage: workload,
    });
    expect(
      evaluateMachineAdmission(state, now, child.id, workload).validBeforeMs,
    ).toBe(now + 5000);
    expect(
      evaluateMachineAdmission(state, now + 5000, child.id, workload)
        .reasonCodes,
    ).toContain("infrastructure_lease_unavailable");
    const engineRetiring: MachineAdmissionContext = {
      ...state,
      allocations: [{ ...parent, engineRetiring: true }, state.allocations[1]!],
    };
    expect(
      evaluateMachineAdmission(engineRetiring, now, child.id, workload)
        .reasonCodes,
    ).toContain("infrastructure_unavailable");
    expect(
      evaluateMachineAdmission(engineRetiring, now, parent.nodeId, workload)
        .allowed,
    ).toBe(true);
    const quarantined: MachineAdmissionContext = {
      ...state,
      allocations: [
        {
          ...parent,
          desiredState: "absent",
          observedState: "unknown",
          cleanupStatus: "pending",
        },
        state.allocations[1]!,
      ],
      claims: state.claims.map((claim) => ({ ...claim, state: "quarantined" })),
    };
    expect(
      evaluateMachineAdmission(quarantined, now, child.id, workload)
        .reasonCodes,
    ).toContain("infrastructure_unavailable");
    expect(
      evaluateMachineAdmission(quarantined, now, parent.nodeId, workload),
    ).toMatchObject({
      allowed: true,
      physicalUsage: backing,
      workloadUsage: workload,
    });

    const returned: MachineAdmissionContext = {
      ...state,
      allocations: [
        { ...parent, childAdmissionUntilMs: null },
        state.allocations[1]!,
      ],
    };
    expect(
      evaluateMachineAdmission(returned, now, child.id, workload).reasonCodes,
    ).toContain("infrastructure_lease_unavailable");
    expect(evaluateMachineAdmission(returned, now, parent.nodeId).allowed).toBe(
      true,
    );
    expect(
      evaluateMachineAdmission(
        {
          ...state,
          allocations: [
            { ...parent, backsChildPools: false },
            state.allocations[1]!,
          ],
        },
        now,
        child.id,
        workload,
      ).reasonCodes,
    ).toContain("infrastructure_unavailable");
  });

  it("expires the Node observation at exactly two minutes and rejects future or invalid timestamps", () => {
    expect(isNodeObservationFresh(now - 119_999, now)).toBe(true);
    expect(isNodeObservationFresh(now - 120_000, now)).toBe(false);
    expect(isNodeObservationFresh(now + 1, now)).toBe(false);
    expect(isNodeObservationFresh(now - 0.5, now)).toBe(false);
    expect(isNodeObservationFresh(null, now)).toBe(false);
  });

  it("uses the attended ceiling only for shared hosts", () => {
    const machine = sharedMachine();
    expect(evaluateMachineAdmission(machine, now, "n", request).allowed).toBe(
      true,
    );
    machine.devicePresence = "unknown";
    expect(
      evaluateMachineAdmission(machine, now, "n", request).reasonCodes,
    ).toContain("human_presence_limited_capacity");
    expect(
      evaluateMachineAdmission(machine, now, "n", {
        ...request,
        cpuMillis: 4000,
      }).reasonCodes,
    ).toContain("machine_capacity_exhausted");
    machine.usageMode = "dedicated";
    expect(evaluateMachineAdmission(machine, now, "n", request).allowed).toBe(
      true,
    );
  });

  it("restores capacity up to the attested and configured limits without changing proof", () => {
    const machine = sharedMachine();
    machine.nodes[0]!.capacityLimit = { ...capacity, memoryMiB: 7000 };
    machine.budget = { maximum: { ...capacity, memoryMiB: 6144 } };
    machine.pools[0]!.capacity = { ...capacity, memoryMiB: 4096 };
    expect(
      evaluateMachineAdmission(machine, now, "n").available.memoryMiB,
    ).toBe(3072);
    machine.pools[0]!.capacity = capacity;
    expect(
      evaluateMachineAdmission(machine, now, "n").available.memoryMiB,
    ).toBe(5976);
  });

  it("does not require a policy or recognize power-only holds as admission blockers", () => {
    const machine = sharedMachine();
    machine.budget = {};
    machine.devicePresence = "unknown";
    machine.holds = [{ id: "hold", kind: "manual", reason: "Keep awake" }];
    expect(evaluateMachineAdmission(machine, now, "n", request).allowed).toBe(
      true,
    );
  });
});
