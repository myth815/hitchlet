import {
  engineStorageConfigured,
  machineStorageConfigured,
} from "../inventory/engine-storage-sql.js";
import { requiresBeforeWake } from "@hitchlet/scheduling/queue";
import { LeaseTiming } from "@hitchlet/leases";
import type { LeaseUsageFacts } from "@hitchlet/contracts/lease-environment";
import {
  devicePresence,
  hostPowerPermitsDelivery,
  deviceSyncTimeoutMs,
  dockerCapabilityMatches,
} from "@hitchlet/inventory";
import {
  MachineBudgetSchema,
  MachineResourcesSchema,
} from "@hitchlet/contracts/admin";
import {
  evaluateMachineAdmission,
  type MachineAdmissionContext,
  type Resources,
} from "@hitchlet/capacity";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";

export const collaboratorMaintenanceHoldMarker = (id: string) =>
  `[collaborator-maintenance:${id}] `;
const collaboratorMaintenancePrefix = "[collaborator-maintenance:";
const leaseTiming: LeaseTiming = new LeaseTiming();

/* One deterministic SQLite read owns all inputs to the pure rule. The exact same expression
 * is compared inside BEGIN IMMEDIATE before writing a claim or policy. Heartbeat updates
 * do not increment Machine.version, so entity-version CAS alone is insufficient. */
const snapshotSql = `SELECT json_object(
 'storageConfigured',(SELECT ${machineStorageConfigured("m")} FROM machines m WHERE m.id=:machineId),
 'machine',(SELECT json_object('id',id,'name',name,'usageMode',usage_mode,'source',source,'admission',admission,'power',observed_power,'lifecycle',power_lifecycle,'review',power_review_id,'architecture',architecture,'version',version,'management',json(management_json)) FROM machines WHERE id=:machineId),
 'device',(SELECT json_object('seen',coalesce(device_live_seen_at_ms,-1),'presence',device_presence,'inventory',json_object('logicalCpu',json_extract(snapshot_json,'$.logicalCpu'),'memoryMiB',json_extract(snapshot_json,'$.memoryMiB'))) FROM host_enrollments WHERE machine_id=:machineId AND device_credential_hash IS NOT NULL),
 'transition',(SELECT id FROM operations WHERE machine_id=:machineId AND kind='environment.power' AND state IN('planned','running','unknown')),
 'pools',json((SELECT json_group_array(json_object('id',id,'parentAllocationId',parent_allocation_id,'capacity',json_object('cpuMillis',total_cpu_millis,'memoryMiB',total_memory_mib,'scratchMiB',total_scratch_mib),'reserve',json_object('cpuMillis',system_cpu_millis,'memoryMiB',system_memory_mib,'scratchMiB',system_scratch_mib),'version',version)) FROM (SELECT * FROM capacity_pools WHERE machine_id=:machineId ORDER BY id))),
 'nodes',json((SELECT json_group_array(json_object('id',id,'name',name,'poolId',pool_id,'admission',admission,'observedHealth',observed_health,'capabilities',json(capabilities_json),'config',json(config_json),'backendKind',backend_kind,'connectionRevisionId',cap_connection_revision,'engineId',cap_engine_id,'providerEvidence',json(cap_provider),'storageConfigured',storage_configured,'version',version,'observedAtMs',observed_at_ms)) FROM (SELECT n.*,pc.current_revision_id AS cap_connection_revision,ri.native_id AS cap_engine_id,r.evidence_json AS cap_provider,${engineStorageConfigured("n", "storage_engine")} AS storage_configured
   FROM nodes n JOIN runtime_identities storage_engine ON storage_engine.id=n.runtime_identity_id LEFT JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1 AND pc.runtime_identity_id=n.runtime_identity_id LEFT JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=n.runtime_identity_id LEFT JOIN runtime_identities ri ON ri.id=r.verified_runtime_identity_id WHERE n.machine_id=:machineId ORDER BY n.id))),
 'allocations',json((SELECT json_group_array(json_object('id',id,'nodeId',node_id,'purpose',purpose,'backsChildPools',json(CASE WHEN EXISTS(
   SELECT 1 FROM hyperv_ubuntu_bases b WHERE b.allocation_id=allocation.id
 ) THEN 'true' ELSE 'false' END),
 'engineRetiring',json(CASE WHEN EXISTS(
   SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||allocation.node_id
     AND o.state IN('planned','running')
 ) THEN 'true' ELSE 'false' END),
 'environmentKind',(SELECT environment_kind FROM image_artifacts WHERE id=allocation.image_artifact_id),
 'backingLease',json((SELECT json_object('state',l.state,'claimedAtMs',l.claimed_at_ms,'expiresAtMs',l.expires_at_ms,'releaseRequestedAtMs',b.release_requested_at_ms)
   FROM hyperv_ubuntu_bases b JOIN leases l ON l.allocation_id=b.allocation_id AND l.generation=allocation.generation
   WHERE b.allocation_id=allocation.id)),
 'desiredState',desired_state,'observedState',observed_state,'cleanupStatus',cleanup_status,'version',version)) FROM (SELECT * FROM allocations WHERE machine_id=:machineId AND (id IN (SELECT allocation_id FROM capacity_claims WHERE state<>'released') OR id IN (SELECT parent_allocation_id FROM capacity_pools WHERE parent_allocation_id IS NOT NULL)) ORDER BY id) allocation)),
 'claims',json((SELECT json_group_array(json_object('id',id,'allocationId',allocation_id,'poolId',pool_id,'state',state,'resources',json_object('cpuMillis',cpu_millis,'memoryMiB',memory_mib,'scratchMiB',scratch_mib),'version',version)) FROM (SELECT c.* FROM capacity_claims c WHERE c.state<>'released' AND (c.allocation_id IN (SELECT id FROM allocations WHERE machine_id=:machineId) OR c.pool_id IN (SELECT id FROM capacity_pools WHERE machine_id=:machineId)) ORDER BY c.id))),
 'holds',json((SELECT json_group_array(json_object('id',id,'kind',kind,'reason',reason,'expiresAt',expires_at_ms)) FROM (SELECT * FROM holds WHERE machine_id=:machineId AND released_at_ms IS NULL ORDER BY id))),
 'maintenance',(SELECT json_object('paused',paused,'diskState',disk_state,'recovering',recovery_json IS NOT NULL,'runtimeDisks',json((SELECT json_group_object(d.key,json(d.value)) FROM json_each(runtime_disks_json) d
     WHERE d.key IN (SELECT id FROM nodes WHERE machine_id=:machineId)))) FROM system_maintenance WHERE singleton=1),
 'controllerEpoch',(SELECT controller_epoch FROM installations WHERE singleton=1)
) AS material`;
// Positional bindings are the worker protocol. Every occurrence binds the same machine.
const materialSql = snapshotSql.replaceAll(":machineId", "?");
const machineParameters = (id: string) =>
  Array<string>(snapshotSql.split(":machineId").length - 1).fill(id);

type Material = {
  storageConfigured: 0 | 1;
  transition: string | null;
  device: {
    seen: number;
    presence: string;
    inventory: { logicalCpu: number; memoryMiB: number } | null;
  } | null;
  maintenance: {
    paused: number;
    diskState: string;
    recovering: number;
    runtimeDisks: Record<
      string,
      {
        state: string;
        observedAtMs: number;
        availableMiB: number;
        reserveMiB: number;
      }
    >;
  } | null;
  machine: {
    lifecycle: string;
    review: string | null;
    id: string;
    name: string;
    source: "local" | "cloud";
    usageMode: "shared" | "dedicated";
    admission: MachineAdmissionContext["admission"];
    power: string;
    architecture: string;
    version: number;
    management: { budget?: unknown; deviceBindingRequired?: true };
  } | null;
  pools: MachineAdmissionContext["pools"];
  nodes: (Omit<
    MachineAdmissionContext["nodes"][number],
    "capabilityExpiresAtMs" | "capabilityProofValid"
  > & {
    version: number;
    capabilities: {
      capacity?: unknown;
      expiresAt?: string;
      toolDiskCache?: unknown;
    };
    config: { executionMode?: string; rootCapacityLimit?: unknown };
    backendKind: string;
    storageConfigured: 0 | 1 | null;
    connectionRevisionId: string | null;
    engineId: string | null;
    providerEvidence: unknown;
  })[];
  allocations: (MachineAdmissionContext["allocations"][number] & {
    backingLease:
      | (LeaseUsageFacts & { releaseRequestedAtMs: number | null })
      | null;
  })[];
  claims: MachineAdmissionContext["claims"];
  holds: (MachineAdmissionContext["holds"][number] & {
    expiresAt: number | null;
  })[];
  controllerEpoch: number | null;
};
export type MachineAdmissionSnapshot = {
  material: string;
  data: Material;
  context: MachineAdmissionContext;
};

export async function loadMachineAdmission(
  db: Storage,
  machineId: string,
  now: number,
): Promise<MachineAdmissionSnapshot> {
  const row = await db.get<{ material: string }>(
    materialSql,
    machineParameters(machineId),
  );
  if (!row) throw new ApplicationError("not_found");
  const data = JSON.parse(row.material) as Material;
  if (!data.machine) throw new ApplicationError("not_found");
  const management = data.machine.management;
  const budget = MachineBudgetSchema.parse(management?.budget ?? {});
  const inventory = data.device?.inventory;
  const deviceInventory =
    inventory &&
    Number.isSafeInteger(inventory.logicalCpu) &&
    inventory.logicalCpu > 0 &&
    Number.isSafeInteger(inventory.memoryMiB) &&
    inventory.memoryMiB > 0
      ? inventory
      : undefined;
  const maintenance = data.maintenance;
  const maintenanceReason = db.writeFailure?.()
    ? "controller_read_only"
    : maintenance?.paused ||
        maintenance?.recovering ||
        maintenance?.diskState !== "healthy"
      ? "controller_maintenance"
      : undefined;
  return {
    material: row.material,
    data,
    context: {
      machineId,
      source: data.machine.source,
      admission: data.machine.admission,
      usageMode: data.machine.usageMode,
      budget,
      deviceBindingRequired:
        data.device === null && management?.deviceBindingRequired === true,
      ...(maintenanceReason ? { maintenanceReason } : {}),
      power:
        !data.machine.review &&
        !data.transition &&
        hostPowerPermitsDelivery(
          data.machine.lifecycle,
          data.machine.power,
          data.device?.seen ?? null,
          now,
        )
          ? "on"
          : "unavailable",
      ...(data.device
        ? {
            devicePresence: devicePresence(
              data.device.seen,
              data.device.presence,
              now,
            ),
            deviceValidBeforeMs: data.device.seen + deviceSyncTimeoutMs,
          }
        : {}),
      pools: data.pools.map((pool) =>
        deviceInventory && pool.parentAllocationId === null
          ? {
              ...pool,
              capacity: {
                ...pool.capacity,
                cpuMillis: Math.min(
                  pool.capacity.cpuMillis,
                  deviceInventory.logicalCpu * 1000,
                ),
                memoryMiB: Math.min(
                  pool.capacity.memoryMiB,
                  deviceInventory.memoryMiB,
                ),
              },
            }
          : pool,
      ),
      nodes: data.nodes.map((node) => {
        const limit = MachineResourcesSchema.safeParse(
          node.capabilities?.capacity,
        );
        const rootLimit = MachineResourcesSchema.safeParse(
          node.config?.rootCapacityLimit,
        );
        const disk =
          node.config.executionMode === "docker"
            ? undefined
            : maintenance?.runtimeDisks[node.id];
        const diskFresh =
          disk && disk.observedAtMs <= now && disk.observedAtMs + 30_000 >= now;
        const diskIssue =
          diskFresh && disk.state !== "healthy"
            ? "runtime_disk_unavailable"
            : disk && !diskFresh
              ? "runtime_disk_unknown"
              : undefined;
        return {
          ...node,
          ...(limit.success ? { capacityLimit: limit.data } : {}),
          ...(rootLimit.success ? { rootCapacityLimit: rootLimit.data } : {}),
          ...(diskIssue ? { availabilityReasons: [diskIssue] } : {}),
          ...(diskFresh && !diskIssue
            ? {
                diskValidBeforeMs: disk.observedAtMs + 30_001,
                diskAvailableMiB: Math.max(
                  0,
                  disk.availableMiB - disk.reserveMiB,
                ),
              }
            : {}),
          ...(node.backendKind === "docker" &&
          node.config.executionMode === "docker"
            ? {
                capabilityProofValid:
                  limit.success &&
                  dockerCapabilityMatches(node.capabilities, {
                    connectionRevisionId: node.connectionRevisionId,
                    engineId: node.engineId,
                    architecture: data.machine!.architecture,
                    providerEvidence: node.providerEvidence,
                  }),
              }
            : {}),
          capabilityExpiresAtMs:
            typeof node.capabilities?.expiresAt === "string"
              ? Date.parse(node.capabilities.expiresAt)
              : null,
        };
      }),
      allocations: data.allocations.map(({ backingLease, ...allocation }) => ({
        ...allocation,
        childAdmissionUntilMs:
          backingLease?.releaseRequestedAtMs === null
            ? leaseTiming.usableUntil(backingLease)
            : null,
      })),
      claims: data.claims,
      holds: data.holds
        .filter((h) => h.expiresAt === null || h.expiresAt > now)
        .map((h) => ({
          ...h,
          reason: h.reason.startsWith(collaboratorMaintenancePrefix)
            ? h.reason.replace(
                /^\[collaborator-maintenance:[0-9a-f-]{36}\] /i,
                "",
              )
            : h.reason,
        })),
    },
  };
}

export function machineAdmissionFence(snapshot: {
  readonly material: string;
  readonly context: MachineAdmissionContext;
}): Statement {
  return {
    kind: "run",
    sql: `UPDATE machines SET version=version WHERE id=? AND (${materialSql})=?`,
    params: [
      snapshot.context.machineId,
      ...machineParameters(snapshot.context.machineId),
      snapshot.material,
    ],
    expectChanges: 1,
  };
}
/** Evaluate every coalesced waiter against one current capacity snapshot.
 * Bind the eligible Ticket/node pairs to the same snapshot at dispatch. */
export async function prepareWakeAdmission(
  db: Storage,
  operationId: string,
  machineId: string,
  now: number,
) {
  const snapshot = await loadMachineAdmission(db, machineId, now);
  const waiters = await db.all<{
    id: string;
    node_id: string;
    requested_cpu_millis: bigint;
    requested_memory_mib: bigint;
    requested_scratch_mib: bigint;
  }>(
    `SELECT t.id,json_extract(o.result_json,'$.targets.'||t.id) node_id,
       t.requested_cpu_millis,t.requested_memory_mib,t.requested_scratch_mib
     FROM operations o JOIN json_each(o.result_json,'$.waiting') w JOIN tickets t ON t.id=w.value
     WHERE o.id=? AND o.machine_id=? AND t.phase='queued' AND t.queue_deadline_ms>?`,
    [operationId, machineId, now],
  );
  const eligible: Record<string, string> = {};
  for (const w of waiters) {
    const evaluation = evaluateMachineAdmission(
      snapshot.context,
      now,
      w.node_id,
      {
        cpuMillis: Number(w.requested_cpu_millis),
        memoryMiB: Number(w.requested_memory_mib),
        scratchMiB: Number(w.requested_scratch_mib),
      },
    );
    if (!evaluation.reasonCodes.some(requiresBeforeWake))
      eligible[w.id] = w.node_id;
  }
  return {
    fence: machineAdmissionFence(snapshot),
    targets: JSON.stringify(eligible),
  };
}
export async function prepareMachineAdmission(
  db: Storage,
  machineId: string,
  nodeId: string,
  requested: Resources,
  now: number,
  operation: "placement" | "memory_expansion" = "placement",
) {
  const snapshot = await loadMachineAdmission(db, machineId, now);
  return evaluatedMachineAdmissionFence(
    snapshot,
    nodeId,
    requested,
    now,
    operation,
  );
}

/** Fences the exact observation used to qualify this reservation and its capacity. */
export function evaluatedMachineAdmissionFence(
  snapshot: MachineAdmissionSnapshot,
  nodeId: string,
  requested: Resources,
  now: number,
  operation: "placement" | "memory_expansion" = "placement",
) {
  const evaluation = evaluateMachineAdmission(
    snapshot.context,
    now,
    nodeId,
    requested,
    operation,
  );
  if (!evaluation.allowed)
    throw new StorageError("STORAGE_CAS_FAILED", evaluation.reasons.join("; "));
  const fence = machineAdmissionFence(snapshot);
  const validBeforeMs: number | null = evaluation.validBeforeMs;
  if (validBeforeMs === null) return fence;
  return {
    ...fence,
    sql: fence.sql + ` AND max(?,${sqliteCurrentTimeMs}) < ?`,
    params: [...(fence.params ?? []), now, validBeforeMs],
  };
}
