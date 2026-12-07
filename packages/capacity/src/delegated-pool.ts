import type { ResourceAmounts } from "@hitchlet/contracts";

/** Usable CPU and memory reported by a verified child execution engine. */
export interface ChildEngineCapacity {
  /** Number of logical CPUs advertised by the verified Engine. */
  readonly cpuCount: number;
  /** Total memory bytes advertised by the verified Engine. */
  readonly memoryBytes: number;
}

/**
 * Derives a child pool from the capacity actually reserved by its parent and
 * the current capacity attested by its execution engine.
 * @param parentClaim - Capacity held by the parent environment.
 * @param engine - Verified child Engine capacity facts.
 * @returns Capacity that can be offered below the parent.
 */
export function delegatedPoolCapacity(
  parentClaim: ResourceAmounts,
  engine: ChildEngineCapacity,
): ResourceAmounts {
  return {
    cpuMillis: Math.min(parentClaim.cpuMillis, engine.cpuCount * 1_000),
    memoryMiB: Math.min(
      parentClaim.memoryMiB,
      Math.floor(engine.memoryBytes / 1024 ** 2),
    ),
    scratchMiB: parentClaim.scratchMiB,
  };
}

/**
 * Checks the existing strict reserve rule for the delegated child pool.
 * @param total - Capacity available to the child environment.
 * @param reserve - Capacity retained by the child platform.
 * @returns Whether every dimension leaves positive capacity for child leases.
 */
export function allowsDelegatedPool(
  total: ResourceAmounts,
  reserve: ResourceAmounts,
): boolean {
  return (
    reserve.cpuMillis < total.cpuMillis &&
    reserve.memoryMiB < total.memoryMiB &&
    reserve.scratchMiB < total.scratchMiB
  );
}
