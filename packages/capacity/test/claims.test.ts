import { describe, expect, it } from "vitest";
import {
  availableCapacity,
  claimConsumesCapacity,
  fits,
} from "@hitchlet/capacity";

describe("resource pool accounting", () => {
  it("subtracts the platform reserve and each unreleased claim in its original units", () => {
    const free = availableCapacity(
      { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 10_000 },
      { cpuMillis: 500, memoryMiB: 1024, scratchMiB: 3000 },
      [
        {
          state: "reserved",
          amounts: { cpuMillis: 125, memoryMiB: 512, scratchMiB: 100 },
        },
        {
          state: "committed",
          amounts: { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 2000 },
        },
        {
          state: "quarantined",
          amounts: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 900 },
        },
        {
          state: "released",
          amounts: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 4000 },
        },
      ],
    );

    expect(free).toEqual({
      cpuMillis: 1875,
      memoryMiB: 4096,
      scratchMiB: 4000,
    });
    expect(fits(free, free)).toBe(true);
    expect(fits(free, { ...free, scratchMiB: 4001 })).toBe(false);
    expect(claimConsumesCapacity("quarantined")).toBe(true);
    expect(claimConsumesCapacity("released")).toBe(false);
  });

  it("preserves a deficit instead of reporting an exhausted pool as exactly full", () => {
    const free = availableCapacity(
      { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 512 },
      { cpuMillis: 100, memoryMiB: 128, scratchMiB: 512 },
      [
        {
          state: "quarantined",
          amounts: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 1 },
        },
      ],
    );

    expect(free.scratchMiB).toBe(-1);
    expect(fits(free, { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 })).toBe(
      false,
    );
  });
});
