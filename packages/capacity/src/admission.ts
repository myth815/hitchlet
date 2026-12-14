import {
  HumanUsePolicySchema,
  type HumanUsePolicy,
} from "@hitchlet/contracts/admin";
import type { HostSnapshot } from "@hitchlet/contracts/internal";
import { classifyFreshHumanPresence } from "@hitchlet/inventory";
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
  manualInventory: boolean;
  capabilityExpiresAtMs: number | null;
  /** Actual Docker proof bound to current configuration; other backends retain their validity model. */
  capabilityProofValid?: boolean;
};
export type MachineAdmissionContext = {
  machineId: string;
  source: string;
  admission: AdmissionState;
  power: string;
  policy: HumanUsePolicy | null;
  policyInvalid?: boolean;
  pools: PoolBudget[];
  allocations: DependencyAllocation[];
  claims: DependencyClaim[];
  nodes: DependencyNode[];
  holds: { id: string; kind: string; reason: string }[];
  observation: {
    snapshot: HostSnapshot;
    receivedAtMs: number;
    authenticated: boolean;
    /** Explicit persisted Agent disablement; expired epoch/boot evidence is only stale. */
    revoked: boolean;
  } | null;
};

/**
 * Evaluates the target against the observed Host envelope before a mode change commits.
 * @param context - Current machine and Node observations and capacity claims.
 * @param now - Controller time in Unix milliseconds.
 * @param nodeId - Node whose planned mode is observed-host admission.
 * @returns Capacity and evidence decision for that planned mode.
 */
export function evaluateObservedHostAdmission(
  context: MachineAdmissionContext,
  now: number,
  nodeId: string,
): ReturnType<typeof evaluateMachineAdmission> {
  return evaluateMachineAdmission(
    {
      ...context,
      nodes: context.nodes.map(
        (node: DependencyNode): DependencyNode =>
          node.id === nodeId ? { ...node, manualInventory: false } : node,
      ),
    },
    now,
    nodeId,
  );
}

/**
 * Builds the conservative policy for constant-online manual inventory.
 *
 * @param root - The administrator's configured physical root pool.
 * @returns The policy limited to the static pool after its system reserve.
 */
export function manualInventoryPolicy(root: PoolBudget): HumanUsePolicy {
  const maximum = Object.fromEntries(
    resourceKeys.map((k) => [
      k,
      Math.max(0, root.capacity[k] - root.reserve[k]),
    ]),
  ) as Resources;
  return HumanUsePolicySchema.parse({
    blockShutdownForAnyInteractiveSession: true,
    blockShutdownOnUnknownPresence: true,
    maximumObservationAgeSeconds: 30,
    admissionDuringInteraction: "within_reserved_budget",
    humanReserved: zeroResources(),
    systemReserve: root.reserve,
    unattendedMaximum: maximum,
    attendedMaximum: maximum,
    cpuPressureLimitPercent: 90,
    memoryPressureLimitPercent: 90,
  });
}

/**
 * Evaluates human use, physical capacity and Node admission from a snapshot.
 *
 * @param context - The machine, pools, allocations and observation to evaluate.
 * @param now - Controller time used for lease and observation checks.
 * @param nodeId - The Node that would receive the request, if one is specified.
 * @param requested - The new CPU, memory and scratch allocation to evaluate.
 * @param operation - New placement or additional memory for a running allocation.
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
  const checkedResources: readonly (keyof Resources)[] = placing
    ? resourceKeys
    : ["memoryMiB"];
  const reasons: string[] = [];
  const reasonCodes: string[] = [];
  const block = (code: string, detail: string) => {
    reasonCodes.push(code);
    reasons.push(detail);
  };
  const roots = context.pools.filter((p) => p.parentAllocationId === null);
  const root = roots[0];
  const node = context.nodes.find((n) => n.id === nodeId);
  const manual = !!node?.manualInventory;
  const policy =
    context.policy ?? (manual && root ? manualInventoryPolicy(root) : null);
  const observation = context.observation;
  const maximumAge =
    Math.min(policy?.maximumObservationAgeSeconds ?? 30, 30) * 1000;
  const observedAt = observation
    ? Date.parse(observation.snapshot.observedAt)
    : NaN;
  const fresh =
    !!observation?.authenticated &&
    observedAt <= observation.receivedAtMs &&
    observation.receivedAtMs <= now &&
    now - observation.receivedAtMs <= maximumAge &&
    now - observedAt <= maximumAge;
  const humanPresence =
    fresh && observation
      ? classifyFreshHumanPresence(
          observation.snapshot,
          observation.receivedAtMs,
          now,
          maximumAge,
        )
      : "unknown";
  const snapshot = fresh ? observation?.snapshot : undefined;
  const cpuPercent = snapshot?.resources?.cpuPercent ?? null;
  const memoryPercent = snapshot?.resources
    ? (snapshot.resources.memoryUsedBytes /
        snapshot.resources.memoryTotalBytes) *
      100
    : null;
  const memoryPressurePercent =
    snapshot?.resources?.memoryPressurePercent ?? null;
  const memoryPressureSource =
    snapshot?.resources?.memoryPressureSource ?? null;
  const boundedPartial =
    !manual &&
    fresh &&
    !!snapshot &&
    snapshot.probeStatus === "partial" &&
    humanPresence !== "unknown" &&
    policy?.admissionDuringInteraction === "within_reserved_budget" &&
    snapshot.resources !== null &&
    memoryPressurePercent !== null &&
    snapshot.unmanagedActivityHold !== true;
  const unmanagedComputeConsent =
    !manual &&
    fresh &&
    !observation?.revoked &&
    snapshot?.probeStatus === "complete" &&
    snapshot.sessionsComplete &&
    humanPresence === "absent" &&
    snapshot.unmanagedActivityHold === true &&
    policy?.admissionDuringInteraction === "within_reserved_budget" &&
    (policy.unmanagedComputeConsentUntilMs ?? 0) > now &&
    cpuPercent !== null &&
    Number.isFinite(cpuPercent) &&
    cpuPercent < policy.cpuPressureLimitPercent &&
    memoryPressurePercent !== null &&
    Number.isFinite(memoryPressurePercent) &&
    memoryPressurePercent < policy.memoryPressureLimitPercent;
  const limitations = manual
    ? [
        "Constant-online manual inventory trial: frozen conservative budget; shared-host use is not verified",
      ]
    : boundedPartial
      ? [
          snapshot?.unmanagedActivityHold === null
            ? "Unmanaged activity remains unknown; only the attended physical envelope is available"
            : "Host observation is partial; only the attended physical envelope is available",
          "Partial Host evidence never authorizes automatic power",
        ]
      : [];
  if (context.holds.some((h) => h.kind === "unmanaged_work"))
    limitations.push(
      "External unmanaged inventory Hold remains; approved physical budget must include its workload and the Hold prevents power actions",
    );
  if (unmanagedComputeConsent)
    limitations.push(
      "Temporary explicit compute consent uses only the attended budget; external work remains held and automatic power remains blocked",
    );
  const admissionAssurance = manual
    ? ("manual_inventory_trial" as const)
    : boundedPartial
      ? ("bounded_partial_host" as const)
      : fresh &&
          snapshot?.probeStatus === "complete" &&
          memoryPressurePercent !== null
        ? ("complete_host" as const)
        : ("unavailable_host" as const);
  const hostObservation = {
    state: !observation
      ? ("missing" as const)
      : observation.revoked
        ? ("revoked" as const)
        : fresh
          ? ("fresh" as const)
          : ("stale" as const),
    humanPresence: humanPresence as "present" | "absent" | "unknown",
    cpuPercent,
    memoryPercent,
    memoryPressurePercent,
    memoryPressureSource,
    unmanagedActivityHold: snapshot?.unmanagedActivityHold ?? null,
    receivedAtMs: observation?.receivedAtMs ?? null,
    probeStatus: snapshot?.probeStatus ?? null,
    sessionsComplete: snapshot?.sessionsComplete ?? null,
    interactiveSessionCount: snapshot?.sessions.length ?? null,
  };
  if (placing) {
    if (context.source !== "local")
      block("locality_unavailable", "Machine source is not local");
    if (context.admission !== "enabled")
      block(
        "machine_admission_blocked",
        `Machine admission is ${context.admission}`,
      );
    if (context.power !== "on")
      block("machine_power_unavailable", `Machine power is ${context.power}`);
  }
  if (roots.length !== 1)
    block(
      "capacity_topology_invalid",
      "Machine must have exactly one physical root pool",
    );
  if (!policy || context.policyInvalid)
    block("human_use_policy_invalid", "Human-use policy is missing or invalid");
  if (nodeId && !node)
    block("capacity_topology_invalid", "Node is not owned by this Machine");
  if (placing) {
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
    // A current, positive Host safety signal always vetoes even the static trial path.
    if (snapshot?.probeStatus === "failed")
      block("host_probe_failed", "Host probe failed");
    if (snapshot?.unmanagedActivityHold === true && !unmanagedComputeConsent)
      block("unmanaged_activity_held", "Unmanaged activity is held");
    if (!manual) {
      if (!fresh)
        block(
          `host_observation_${hostObservation.state}`,
          `Host observation is ${hostObservation.state}`,
        );
      if (snapshot?.probeStatus !== "complete" && !boundedPartial)
        block(
          "host_observation_incomplete",
          "Host workload observation is incomplete",
        );
      if (humanPresence === "unknown")
        block("human_presence_unknown", "Human presence is unknown");
      if (
        snapshot?.unmanagedActivityHold !== false &&
        !boundedPartial &&
        !unmanagedComputeConsent
      )
        block(
          "unmanaged_activity_unknown",
          "Unmanaged activity is unknown or held",
        );
    }
    if (policy) {
      if (
        humanPresence === "present" &&
        policy.admissionDuringInteraction === "block_new"
      )
        block(
          "human_presence_blocked",
          "Interactive session blocks new allocations",
        );
      // Unknown human use in a static trial always receives the attended (smaller) ceiling.
      if (
        manual &&
        policy.admissionDuringInteraction !== "within_reserved_budget"
      )
        block(
          "human_use_policy_invalid",
          "Manual inventory trial requires an explicit attended budget",
        );
      if (
        (!manual || cpuPercent !== null) &&
        (cpuPercent === null || cpuPercent >= policy.cpuPressureLimitPercent)
      )
        block(
          "cpu_pressure_blocked",
          "CPU pressure is unknown or above policy",
        );
      if (
        (!manual || memoryPressurePercent !== null) &&
        (memoryPressurePercent === null ||
          memoryPressurePercent >= policy.memoryPressureLimitPercent)
      )
        block(
          "memory_pressure_blocked",
          "Memory pressure is unknown or above policy",
        );
    }
  }
  if (policy) {
    for (const p of context.pools)
      for (const k of resourceKeys) {
        if (
          !Number.isSafeInteger(p.capacity[k]) ||
          !Number.isSafeInteger(p.reserve[k]) ||
          p.reserve[k] > p.capacity[k]
        )
          block("capacity_budget_invalid", `Invalid pool ${p.id} ${k} budget`);
      }
    if (root)
      for (const k of resourceKeys) {
        if (policy.systemReserve[k] !== root.reserve[k])
          block(
            "capacity_budget_invalid",
            `Root ${k} reserve does not match policy`,
          );
        if (
          policy.systemReserve[k] + policy.attendedMaximum[k] >
            root.capacity[k] ||
          policy.systemReserve[k] + policy.unattendedMaximum[k] >
            root.capacity[k]
        )
          block(
            "capacity_budget_invalid",
            `Policy ${k} ceiling exceeds physical budget`,
          );
      }
  }
  for (const hold of placing ? context.holds : [])
    if (["maintenance", "recovery"].includes(hold.kind))
      block("machine_hold", `Hold: ${hold.reason}`);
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
  // Only a requested/occupied subtree needs a running base. An unused, stopped base
  // may retain its child-pool definition and disk without disabling unrelated Nodes.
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
    for (const k of checkedResources)
      if (
        !Number.isSafeInteger(used[k]) ||
        used[k] + pool.reserve[k] > pool.capacity[k]
      )
        block("capacity_exhausted", `Pool ${pool.id} ${k} is over budget`);
    if (pool.parentAllocationId !== null) {
      const parent = context.allocations.find(
        (a) => a.id === pool.parentAllocationId,
      );
      const parentClaims = active.filter(
        (c) => c.allocationId === parent?.id && c.state === "committed",
      );
      const backing = parentClaims.reduce(
        (sum, c) => addResources(sum, c.resources),
        zeroResources(),
      );
      if (
        requiredPools.has(pool.id) &&
        (!parent ||
          (parent.purpose !== "infrastructure" && !parent.backsChildPools) ||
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
          checkedResources.some((k) => pool.capacity[k] > backing[k]))
      )
        block(
          "infrastructure_capacity_unavailable",
          `Child pool ${pool.id} exceeds committed infrastructure backing`,
        );
      if (parent && targetPools.has(pool.id)) {
        if (
          parent.environmentKind !== "vm" ||
          !["pending", "running"].includes(parent.cleanupStatus)
        ) {
          block(
            "infrastructure_unavailable",
            `Infrastructure dependency ${parent.id} cannot accept new work`,
          );
        }
        if (parent.backsChildPools && placing) {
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
        .reduce((sum, p) => addResources(sum, p.capacity), zeroResources());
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
  const targetPool = context.pools.find((p) => p.id === node?.poolId);
  if (targetPool) {
    for (const k of checkedResources)
      if (
        usage.get(targetPool.id)![k] + targetPool.reserve[k] + requested[k] >
        targetPool.capacity[k]
      )
        block("capacity_exhausted", `Insufficient ${k} in Node pool`);
  }
  const ceiling = policy
    ? humanPresence === "absent" &&
      !manual &&
      !boundedPartial &&
      !unmanagedComputeConsent
      ? policy.unattendedMaximum
      : policy.attendedMaximum
    : zeroResources();
  const proposedPhysical =
    targetPool?.id === root?.id
      ? addResources(physicalUsage, requested)
      : physicalUsage;
  if (policy)
    for (const k of checkedResources)
      if (proposedPhysical[k] > ceiling[k])
        block(
          "machine_capacity_exhausted",
          `Machine ${k} exceeds ${humanPresence === "absent" && !manual && !boundedPartial && !unmanagedComputeConsent ? "unattended" : "attended"} ceiling`,
        );
  const available = Object.fromEntries(
    resourceKeys.map((k) => [
      k,
      Math.max(
        0,
        Math.min(
          (targetPool?.capacity[k] ?? 0) -
            (targetPool?.reserve[k] ?? 0) -
            (usage.get(targetPool?.id ?? "")?.[k] ?? 0),
          targetPool?.id === root?.id
            ? ceiling[k] - physicalUsage[k]
            : Number.MAX_SAFE_INTEGER,
        ),
      ),
    ]),
  ) as Resources;
  // Capacity admission knows safety facts, not the trusted native power grant.
  const shutdownReasons: string[] = [];
  if (humanPresence !== "absent")
    shutdownReasons.push(`Human presence is ${humanPresence}`);
  if (snapshot?.probeStatus !== "complete" || !fresh)
    shutdownReasons.push("Host evidence is incomplete or stale");
  if (snapshot?.unmanagedActivityHold !== false)
    shutdownReasons.push("Unmanaged activity is unknown or held");
  shutdownReasons.push(...context.holds.map((h) => `Hold: ${h.reason}`));
  if (active.length) shutdownReasons.push("Unreleased capacity claims remain");
  const validityBoundaries: number[] = childAdmissionDeadlines;
  const nodeValidBeforeMs: number | null = nodeObservationValidBefore(
    node?.observedAtMs ?? null,
  );
  if (placing && nodeValidBeforeMs !== null)
    validityBoundaries.push(nodeValidBeforeMs);
  if (
    placing &&
    node &&
    node.capabilityProofValid === undefined &&
    node.capabilityExpiresAtMs !== null &&
    Number.isFinite(node.capabilityExpiresAtMs)
  )
    validityBoundaries.push(node.capabilityExpiresAtMs);
  // Static manual inventory uses the attended envelope. Positive Host observations
  // can veto that path but a stale observation cannot make an allowed decision unsafe.
  if (!manual && fresh && observation)
    validityBoundaries.push(
      Math.min(observedAt, observation.receivedAtMs) + maximumAge + 1,
    );
  if (
    unmanagedComputeConsent &&
    policy?.unmanagedComputeConsentUntilMs !== undefined
  )
    validityBoundaries.push(policy.unmanagedComputeConsentUntilMs);
  const validBeforeMs: number | null =
    reasons.length === 0 && validityBoundaries.length > 0
      ? Math.min(...validityBoundaries)
      : null;
  return {
    validBeforeMs,
    admissionAssurance,
    limitations,
    unmanagedComputeConsent,
    allowed: reasons.length === 0,
    reasons: [...new Set(reasons)],
    reasonCodes: [...new Set(reasonCodes)],
    hostObservation,
    policy,
    manual,
    physicalUsage,
    workloadUsage,
    available,
    ceiling,
    shutdownReasons,
    usage,
  };
}
