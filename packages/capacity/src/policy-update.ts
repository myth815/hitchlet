import type { HumanUsePolicy } from "@hitchlet/contracts/admin";
import {
  resourceKeys,
  zeroResources,
  type DependencyClaim,
  type PoolBudget,
} from "./admission.js";

/** Facts required to decide whether a physical-machine policy can be applied. */
export type MachinePolicyUpdateContext = {
  readonly pools: readonly PoolBudget[];
  readonly claims: readonly DependencyClaim[];
  readonly policy: HumanUsePolicy | null;
};

/**
 * Determines whether the new physical-machine policy fits capacity and current claims.
 * @param context - Physical pool, unreleased claims, and proposed policy.
 * @returns Reasons that prevent applying the policy.
 */
export function machinePolicyUpdateReasons(
  context: MachinePolicyUpdateContext,
): string[] {
  const roots = context.pools.filter(
    (pool) => pool.parentAllocationId === null,
  );
  const root = roots[0];
  const policy = context.policy;
  if (!root || roots.length !== 1 || !policy)
    return ["One physical root pool and valid policy are required"];

  const used = context.claims
    .filter((claim) => claim.poolId === root.id && claim.state !== "released")
    .reduce(
      (sum, claim) => ({
        cpuMillis: sum.cpuMillis + claim.resources.cpuMillis,
        memoryMiB: sum.memoryMiB + claim.resources.memoryMiB,
        scratchMiB: sum.scratchMiB + claim.resources.scratchMiB,
      }),
      zeroResources(),
    );

  return resourceKeys.flatMap((resource) =>
    policy.systemReserve[resource] + policy.unattendedMaximum[resource] >
      root.capacity[resource] ||
    policy.systemReserve[resource] + policy.attendedMaximum[resource] >
      root.capacity[resource]
      ? [`Policy ${resource} ceiling plus reserve exceeds root capacity`]
      : used[resource] + policy.systemReserve[resource] >
          root.capacity[resource]
        ? [`Reserve ${resource} conflicts with unreleased physical claims`]
        : [],
  );
}

/**
 * Checks the optional temporary authorization for unmanaged compute.
 * @param policy - Proposed human-use policy.
 * @param nowMs - Current controller time.
 * @returns Whether the consent is absent or ends within the next hour.
 */
export function hasValidUnmanagedComputeConsent(
  policy: HumanUsePolicy,
  nowMs: number,
): boolean {
  const untilMs = policy.unmanagedComputeConsentUntilMs;
  return (
    untilMs === undefined || (untilMs > nowMs && untilMs <= nowMs + 3_600_000)
  );
}
