import { describe, expect, it } from "vitest";
import { hostSnapshotSchema } from "../src/host-observation.js";

const base = {
  machineId: "00000000-0000-4000-8000-000000000001",
  agentId: "00000000-0000-4000-8000-000000000002",
  bootId: "00000000-0000-4000-8000-000000000003",
  sequence: 1,
  observedAt: "2026-10-20T00:00:00.000Z",
  probeStatus: "complete" as const,
  sessionsComplete: true,
  sessions: [],
  activeInteraction: false as const,
  resources: { cpuPercent: 2, memoryUsedBytes: 1, memoryTotalBytes: 2 },
  unmanagedActivityHold: false,
  errorCodes: [],
};

describe("host observation contract", () => {
  it("rejects impossible identity and measurement inputs", () => {
    expect(
      hostSnapshotSchema.safeParse({ ...base, observedAt: "invalid-timestamp" })
        .success,
    ).toBe(false);
    expect(
      hostSnapshotSchema.safeParse({ ...base, sequence: -1 }).success,
    ).toBe(false);
    expect(
      hostSnapshotSchema.safeParse({ ...base, machineId: "not-an-id" }).success,
    ).toBe(false);
    expect(
      hostSnapshotSchema.safeParse({
        ...base,
        resources: { cpuPercent: 2, memoryUsedBytes: 3, memoryTotalBytes: 2 },
      }).success,
    ).toBe(false);
  });

  it("requires complete probes to contain all measurements and no errors", () => {
    expect(
      hostSnapshotSchema.safeParse({
        ...base,
        probeStatus: "complete",
        resources: null,
      }).success,
    ).toBe(false);
    expect(
      hostSnapshotSchema.safeParse({
        ...base,
        probeStatus: "failed",
        sessionsComplete: false,
        resources: null,
        unmanagedActivityHold: null,
        errorCodes: [],
      }).success,
    ).toBe(false);
  });

  it("validates internally consistent native memory pressure measurements", () => {
    const availableMemory = {
      ...base,
      resources: {
        cpuPercent: 2,
        memoryUsedBytes: 1,
        memoryTotalBytes: 2,
        memoryAvailableBytes: 0,
        memoryAvailableTotalBytes: 1000,
        memoryAvailablePercent: 99,
        memoryPressurePercent: 1,
        memoryPressureSource: "linux_memavailable" as const,
      },
    };
    expect(hostSnapshotSchema.safeParse(availableMemory).success).toBe(false);
    expect(
      hostSnapshotSchema.safeParse({
        ...availableMemory,
        resources: {
          ...availableMemory.resources,
          memoryAvailablePercent: 0,
          memoryPressurePercent: 100,
        },
      }).success,
    ).toBe(true);
  });
});
