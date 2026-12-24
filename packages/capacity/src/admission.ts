import type { MachineBudget } from "@hitchlet/contracts/admin";
import {
  isNodeObservationFresh,
  nodeObservationValidBefore,
} from "./observation.js";

export type Resources = {
  cpuMillis: number;
  memoryMiB: number;
  scratchMiB: number;
};
export const resourceKeys = ["cpuMillis", "memoryMiB", "scratchMiB"] as const;
export const zeroResources = (): Resources => ({
  cpuMillis: 0,
  memoryMiB: 0,
  scratchMiB: 0,
});
/**
 * Adds CPU, memory and scratch resources component by component.
 *
 * @param a - First set of resource amounts.
 * @param b - Second set of resource amounts.
 * @returns The combined resource amounts.
 */
export function addResources(a: Resources, b: Resources): Resources {
  return Object.fromEntries(
    resourceKeys.map((k) => [k, a[k] + b[k]]),
  ) as Resources;
}
export type PoolBudget = {
  id: string;
  parentAllocationId: string | null;
  capacity: Resources;
  reserve: Resources;
};
export type DependencyAllocation = {
  id: string;
  nodeId: string;
  purpose: string;
  /** This allocation supplies capacity to child pools under a platform Ticket. */
  backsChildPools?: boolean;
  /** The backing engine is draining for detachment or native removal. */
  engineRetiring?: boolean;
  /** Exclusive Lease deadline for new work; null means the parent grants no new use. */
  childAdmissionUntilMs?: number | null;
  /** Kind of the parent artifact that physically owns its child pool. */
  environmentKind?: string | null;
  desiredState: string;
  observedState: string;
  cleanupStatus: string;
};
export type DependencyClaim = {
  id: string;
  allocationId: string;
  poolId: string;
  state: string;
  resources: Resources;
};
export type AdmissionState = "enabled" | "draining" | "disabled";
export type NodeHealth = "healthy" | "degraded" | "unknown" | "lost";
export type DependencyNode = {
  id: string;
  name: string;
  poolId: string;
  admission: AdmissionState;
  observedHealth: NodeHealth;
  observedAtMs: number | null;
  capacityLimit?: Resources;
  rootCapacityLimit?: Resources;
  availabilityReasons?: string[];
  diskValidBeforeMs?: number;
  diskAvailableMiB?: number;
  capabilityExpiresAtMs: number | null;
  /** Actual Docker proof bound to current configuration; other backends retain their validity model. */
  capabilityProofValid?: boolean;
};
export type MachineAdmissionContext = {
  machineId: string;
  source: string;
  admission: AdmissionState;
  power: string;
  devicePresence?: "present" | "absent" | "unknown";
  deviceValidBeforeMs?: number;
  usageMode: "shared" | "dedicated";
  budget: MachineBudget;
  maintenanceReason?: string;
  deviceBindingRequired?: boolean;
  pools: PoolBudget[];
  allocations: DependencyAllocation[];
  claims: DependencyClaim[];
  nodes: DependencyNode[];
  holds: { id: string; kind: string; reason: string }[];
};

/**
 * Evaluates human use, physical capacity and Node admission from a snapshot.
 *
 * @param context - The machine, pools, allocations and observation to evaluate.
 * @param now - Controller time used for lease and observation checks.
 * @param nodeId - The Node that would receive the request, if one is specified.
 * @param requested - The new CPU, memory and scratch allocation to evaluate.
 * @returns Admission, reasons, capacity budgets and the exclusive validity boundary of an allowed decision.
 * @remarks Callers making a persistent allocation must fence this snapshot at write time.
 */
export function evaluateMachineAdmission(
  context: MachineAdmissionContext,
  now: number,
  nodeId?: string,
  requested = zeroResources(),
  operation: "placement" | "memory_expansion" = "placement",
) {
  const placing = operation === "placement";
  const checkedResources = placing ? resourceKeys : (["memoryMiB"] as const);
  const reasons: string[] = [];
  const reasonCodes: string[] = [];
  const block = (code: string, detail: string) => {
    reasonCodes.push(code);
    reasons.push(detail);
  };
  const roots = context.pools.filter((p) => p.parentAllocationId === null);
  const root = roots[0];
  const node = context.nodes.find((n) => n.id === nodeId);
  const humanPresence = context.devicePresence ?? "unknown";
  const attended = context.usageMode === "shared" && humanPresence !== "absent";
  if (roots.length !== 1)
    block(
      "capacity_topology_invalid",
      "Machine must have exactly one physical root pool",
    );
  if (nodeId && !node)
    block("capacity_topology_invalid", "Node is not owned by this Machine");
  if (placing) {
    if (context.maintenanceReason)
      block(context.maintenanceReason, "Controller cannot accept new work");
    for (const reason of node?.availabilityReasons ?? [])
      block(reason, "Runtime disk unavailable");
    if (
      node?.diskAvailableMiB !== undefined &&
      requested.scratchMiB > node.diskAvailableMiB
    )
      block(
        "runtime_disk_unavailable",
        "Runtime disk cannot fit requested scratch",
      );
    if (context.source !== "local")
      block("locality_unavailable", "Machine source is not local");
    if (context.admission !== "enabled")
      block(
        "machine_admission_blocked",
        `Machine admission is ${context.admission}`,
      );
    if (context.deviceBindingRequired)
      block(
        "device_binding_required",
        "Attach the device to its original machine",
      );
    if (context.power !== "on")
      block("machine_power_unavailable", `Machine power is ${context.power}`);
    if (node && node.admission !== "enabled")
      block("node_admission_blocked", `Node admission is ${node.admission}`);
    if (node && node.observedHealth !== "healthy")
      block("node_health_unavailable", `Node health is ${node.observedHealth}`);
    if (node && !isNodeObservationFresh(node.observedAtMs, now))
      block("node_observation_stale", "Node observation is stale or unknown");
    if (node?.capabilityProofValid === false)
      block(
        "capabilities_unavailable",
        "Node capability evidence does not match current configuration",
      );
    if (
      node &&
      node.capabilityProofValid === undefined &&
      (node.capabilityExpiresAtMs === null ||
        !Number.isFinite(node.capabilityExpiresAtMs) ||
        node.capabilityExpiresAtMs <= now)
    )
      block(
        "capabilities_expired",
        "Node capabilities are expired or unverified",
      );
    if (attended && context.budget.blockWhileInUse)
      block(
        humanPresence === "unknown"
          ? "human_presence_unknown"
          : "human_presence_blocked",
        humanPresence === "unknown"
          ? "Interactive use could not be confirmed"
          : "Interactive use blocks new allocations",
      );
    for (const hold of context.holds)
      if (["maintenance", "recovery"].includes(hold.kind))
        block("machine_hold", `Hold: ${hold.reason}`);
  }
  const active = context.claims.filter((c) => c.state !== "released");
  const usage = new Map(context.pools.map((p) => [p.id, zeroResources()]));
  let workloadUsage = zeroResources();
  for (const claim of active) {
    const allocation = context.allocations.find(
      (a) => a.id === claim.allocationId,
    );
    const pool = context.pools.find((p) => p.id === claim.poolId);
    if (!pool || !allocation) {
      block("capacity_topology_invalid", "Claim ownership is inconsistent");
      continue;
    }
    usage.set(pool.id, addResources(usage.get(pool.id)!, claim.resources));
    if (allocation.purpose !== "infrastructure" && !allocation.backsChildPools)
      workloadUsage = addResources(workloadUsage, claim.resources);
    // Every allocation is charged to its Node pool; cross-pool claims cannot evade the root envelope.
    if (
      context.nodes.find((n) => n.id === allocation.nodeId)?.poolId !== pool.id
    )
      block(
        "capacity_topology_invalid",
        "Claim is outside its allocation Node pool",
      );
  }
  // Only the requested branch needs to be running. Other branches still
  // require physical backing for their retained Claims.
  const targetPools = new Set<string>();
  let destination: PoolBudget | undefined = context.pools.find(
    (pool) => pool.id === node?.poolId,
  );
  while (destination && !targetPools.has(destination.id)) {
    targetPools.add(destination.id);
    const parent = context.allocations.find(
      (allocation) => allocation.id === destination?.parentAllocationId,
    );
    const owner = context.nodes.find(
      (candidate) => candidate.id === parent?.nodeId,
    );
    destination = context.pools.find((pool) => pool.id === owner?.poolId);
  }
  const childAdmissionDeadlines: number[] = [];
  const requiredPools = new Set(active.map((c) => c.poolId));
  if (node) requiredPools.add(node.poolId);
  for (let pass = 0; pass < context.pools.length; pass++)
    for (const p of context.pools) {
      if (!requiredPools.has(p.id) || !p.parentAllocationId) continue;
      const parent = context.allocations.find(
          (a) => a.id === p.parentAllocationId,
        ),
        parentNode = context.nodes.find((n) => n.id === parent?.nodeId);
      if (parentNode) requiredPools.add(parentNode.poolId);
    }
  for (const pool of context.pools) {
    const used = usage.get(pool.id)!;
    const selected = targetPools.has(pool.id);
    for (const k of checkedResources)
      if (
        !Number.isSafeInteger(used[k]) ||
        ((selected || pool.id === root?.id) &&
          used[k] + pool.reserve[k] > pool.capacity[k])
      )
        block("capacity_exhausted", `Pool ${pool.id} ${k} is over budget`);
    if (pool.parentAllocationId !== null) {
      const parent = context.allocations.find(
        (a) => a.id === pool.parentAllocationId,
      );
      const parentClaims = active.filter(
        (c) =>
          c.allocationId === parent?.id &&
          (!selected || c.state === "committed"),
      );
      const backing = parentClaims.reduce(
        (sum, c) => addResources(sum, c.resources),
        zeroResources(),
      );
      if (
        selected &&
        (!parent ||
          (parent.purpose !== "infrastructure" && !parent.backsChildPools) ||
          parent.engineRetiring ||
          parent.desiredState !== "present" ||
          parent.observedState !== "running" ||
          parent.cleanupStatus === "complete")
      )
        block(
          "infrastructure_unavailable",
          `Infrastructure dependency ${pool.parentAllocationId} is not running`,
        );
      if (
        requiredPools.has(pool.id) &&
        (parentClaims.length === 0 ||
          checkedResources.some(
            (k) => (selected ? pool.capacity[k] : used[k]) > backing[k],
          ))
      )
        block(
          "infrastructure_capacity_unavailable",
          `Child pool ${pool.id} exceeds its infrastructure backing`,
        );
      if (parent && selected) {
        if (
          parent.environmentKind !== "vm" ||
          !["pending", "running"].includes(parent.cleanupStatus)
        ) {
          block(
            "infrastructure_unavailable",
            `Infrastructure dependency ${parent.id} cannot accept new work`,
          );
        }
        if (parent.backsChildPools) {
          const until = parent.childAdmissionUntilMs;
          if (until == null || !Number.isSafeInteger(until) || now >= until) {
            block(
              "infrastructure_lease_unavailable",
              `Backing Lease for ${parent.id} cannot accept new work`,
            );
          } else {
            childAdmissionDeadlines.push(until);
          }
        }
      }
      const siblings = context.pools
        .filter((p) => p.parentAllocationId === pool.parentAllocationId)
        .reduce(
          (sum, p) =>
            addResources(sum, selected ? p.capacity : usage.get(p.id)!),
          zeroResources(),
        );
      if (
        requiredPools.has(pool.id) &&
        checkedResources.some((k) => siblings[k] > backing[k])
      )
        block(
          "infrastructure_capacity_unavailable",
          `Child pools exceed infrastructure ${pool.parentAllocationId} backing`,
        );
      // Walk ownership through Node pools. Missing parents and cycles fail closed.
      let cursor: PoolBudget | undefined = pool;
      const seen = new Set<string>();
      while (cursor?.parentAllocationId) {
        if (seen.has(cursor.id)) {
          block("capacity_topology_invalid", "Capacity dependency cycle");
          break;
        }
        seen.add(cursor.id);
        const owner = context.allocations.find(
          (a) => a.id === cursor?.parentAllocationId,
        );
        const ownerNode = context.nodes.find((n) => n.id === owner?.nodeId);
        cursor = context.pools.find((p) => p.id === ownerNode?.poolId);
      }
      if (cursor?.id !== root?.id)
        block(
          "capacity_topology_invalid",
          `Pool ${pool.id} is not rooted in this Machine`,
        );
    }
  }
  const physicalUsage = root ? usage.get(root.id)! : zeroResources();
  const targetPool = node
    ? context.pools.find((p) => p.id === node.poolId)
    : root;
  const rootCeiling = (key: keyof Resources, includeAttended: boolean) =>
    Math.max(
      0,
      Math.min(
        root ? root.capacity[key] - root.reserve[key] : 0,
        context.budget.maximum?.[key] ?? Infinity,
        includeAttended && attended
          ? (context.budget.attendedMaximum?.[key] ?? Infinity)
          : Infinity,
        node?.rootCapacityLimit?.[key] ?? Infinity,
      ),
    );
  const available = zeroResources();
  for (const k of checkedResources) {
    const total = Math.min(
      targetPool?.capacity[k] ?? 0,
      node?.capacityLimit?.[k] ?? Infinity,
    );
    const balance =
      total -
      (targetPool?.reserve[k] ?? 0) -
      (usage.get(targetPool?.id ?? "")?.[k] ?? 0);
    const physicalBalance = rootCeiling(k, true) - physicalUsage[k];
    const isRoot = targetPool?.id === root?.id;
    available[k] = Math.max(
      0,
      Math.min(balance, isRoot ? physicalBalance : Infinity),
    );
    if (balance < requested[k])
      block("capacity_exhausted", `Insufficient ${k} in Node pool`);
    const proposed = physicalUsage[k] + (isRoot ? requested[k] : 0);
    if (physicalBalance < (isRoot ? requested[k] : 0)) {
      const needsPresence =
        humanPresence === "unknown" && proposed <= rootCeiling(k, false);
      block(
        needsPresence
          ? "human_presence_limited_capacity"
          : "machine_capacity_exhausted",
        `Insufficient ${k} in physical root pool`,
      );
    }
  }
  const validityBoundaries: number[] = childAdmissionDeadlines;
  if (node?.diskValidBeforeMs !== undefined)
    validityBoundaries.push(node.diskValidBeforeMs);
  if (context.deviceValidBeforeMs !== undefined)
    validityBoundaries.push(context.deviceValidBeforeMs);
  const nodeValidBeforeMs: number | null = nodeObservationValidBefore(
    node?.observedAtMs ?? null,
  );
  if (nodeValidBeforeMs !== null) validityBoundaries.push(nodeValidBeforeMs);
  if (
    node &&
    node.capabilityProofValid === undefined &&
    node.capabilityExpiresAtMs !== null &&
    Number.isFinite(node.capabilityExpiresAtMs)
  )
    validityBoundaries.push(node.capabilityExpiresAtMs);
  const validBeforeMs: number | null =
    reasons.length === 0 && validityBoundaries.length > 0
      ? Math.min(...validityBoundaries)
      : null;
  return {
    validBeforeMs,
    allowed: reasons.length === 0,
    reasons: [...new Set(reasons)],
    reasonCodes: [...new Set(reasonCodes)],
    humanPresence,
    physicalUsage,
    workloadUsage,
    available,
    usage,
  };
}
