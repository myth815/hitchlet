import type { ResourceAmounts } from "@hitchlet/contracts";

export type Capacity = ResourceAmounts;
export type CapacityClaimState =
  | "reserved"
  | "committed"
  | "quarantined"
  | "released";

/**
 * Determines whether a claim still occupies capacity.
 *
 * @param state - The persisted claim state.
 * @returns Whether the claim must remain in capacity accounting.
 */
export function claimConsumesCapacity(state: CapacityClaimState): boolean {
  return state !== "released";
}

/**
 * Computes the amounts still available in a resource pool.
 *
 * @param total - The physical or delegated capacity of the pool.
 * @param platformReserve - Amounts retained for the platform.
 * @param claims - Claims charged to the pool.
 * @returns Remaining CPU millicores, memory MiB and scratch MiB.
 * @remarks A deficit remains negative so callers can distinguish overcommitment.
 */
export function availableCapacity(
  total: Capacity,
  platformReserve: Capacity,
  claims: readonly { state: CapacityClaimState; amounts: Capacity }[],
): Capacity {
  const used = claims
    .filter((claim) => claimConsumesCapacity(claim.state))
    .reduce((sum, claim) => add(sum, claim.amounts), zero());
  return {
    cpuMillis: total.cpuMillis - platformReserve.cpuMillis - used.cpuMillis,
    memoryMiB: total.memoryMiB - platformReserve.memoryMiB - used.memoryMiB,
    scratchMiB: total.scratchMiB - platformReserve.scratchMiB - used.scratchMiB,
  };
}

/**
 * Checks whether a request fits every resource dimension.
 *
 * @param available - Capacity available in the pool.
 * @param requested - Capacity requested by a candidate allocation.
 * @returns Whether the pool can cover the full request.
 */
export function fits(available: Capacity, requested: Capacity): boolean {
  return (
    available.cpuMillis >= requested.cpuMillis &&
    available.memoryMiB >= requested.memoryMiB &&
    available.scratchMiB >= requested.scratchMiB
  );
}

/**
 * Creates an empty capacity accumulator.
 *
 * @returns Zero capacity in every resource dimension.
 */
function zero(): Capacity {
  return { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 };
}
/**
 * Adds capacity amounts with identical units.
 *
 * @param a - First capacity amount.
 * @param b - Second capacity amount.
 * @returns Total capacity per resource dimension.
 */
function add(a: Capacity, b: Capacity): Capacity {
  return {
    cpuMillis: a.cpuMillis + b.cpuMillis,
    memoryMiB: a.memoryMiB + b.memoryMiB,
    scratchMiB: a.scratchMiB + b.scratchMiB,
  };
}

/**
 * Checks the configured host CPU and memory budget against verified hardware.
 * @param budget - Configured CPU and memory limits for the physical pool.
 * @param hardware - Native CPU count and memory size observed by the Provider.
 * @returns Whether the configured limits fit the observed physical host.
 */
export function fitsObservedHostBudget(
  budget: Readonly<Pick<Capacity, "cpuMillis" | "memoryMiB">>,
  hardware: Readonly<{ cpuCount: unknown; memoryBytes: unknown }>,
): boolean {
  const { cpuCount, memoryBytes } = hardware;
  return (
    typeof cpuCount === "number" &&
    Number.isSafeInteger(cpuCount) &&
    cpuCount > 0 &&
    typeof memoryBytes === "number" &&
    Number.isSafeInteger(memoryBytes) &&
    memoryBytes > 0 &&
    budget.cpuMillis <= cpuCount * 1000 &&
    budget.memoryMiB <= Math.floor(memoryBytes / 1024 ** 2)
  );
}
