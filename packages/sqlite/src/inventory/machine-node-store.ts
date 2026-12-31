import { mergeCheckoutProviderAttestation } from "./checkout-provider-attestation-merge.js";
import { qualifyMachineSql } from "./host-power.js";
import { randomUUID } from "node:crypto";
import { StorageError, type Storage } from "../index.js";
import {
  resourceNodeStatus,
  type ResourceNodeStatus,
} from "@hitchlet/contracts";
import {
  ContainerResourceNode,
  VirtualMachineResourceNode,
} from "@hitchlet/environments";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  DockerEngineResourceNode,
  currentDeviceSync,
  engineDisplayName,
  reviseEngineStorage,
  HostEngine,
  HostResourceNode,
  DockerCapabilityQualification,
  VirtualMachineEngineResourceNode,
  validAttestedCapability,
  type TartQualificationDecision,
  type TartQualificationCommit,
  type TartQualificationTarget,
  type AdminInstallationView,
  type AdminNodeView,
  type CreateMachineCommand,
  type DockerNodeAttestationCommand,
  type DockerObservationSnapshot,
  type MachineBudgetCommand,
  type MachineBudgetReceipt,
  type MachineInventoryStore,
  type MachineReceipt,
  type MachineRenameReceipt,
  type MachineUsageModeReceipt,
  type NodeCapabilityAttestationReceipt,
  type NodeInventoryStore,
  type NodeRegistrationDecision,
  type NodeRegistrationOperator,
  type NodeRegistrationTarget,
  type NodeRuntimeConfigCommand,
  type NodeRuntimeConfigReceipt,
  type RegisterInventoryNode,
  type RuntimeFactsRequest,
  type TartAttestationTarget,
  type TartNodeRuntimeConfigCommand,
  type TartObservationSnapshot,
} from "@hitchlet/inventory";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { registrationHardware } from "@hitchlet/inventory";
import {
  evaluateMachineAdmission,
  isNodeObservationFresh,
  resourceKeys,
  zeroResources,
} from "@hitchlet/capacity";
import {
  loadMachineAdmission,
  type MachineAdmissionSnapshot,
} from "../tickets/machine-admission.js";
import {
  EngineStorageRevisionSchema,
  engineStorageUnconfigured,
  type VerifiedEngineStorageUpdate,
  type EngineDeploymentReceipt,
  type MachineDependencyView,
  type MachineUsageMode,
} from "@hitchlet/contracts/admin";
import type { DockerFailure } from "@hitchlet/contracts/internal";
import {
  canonicalJson,
  integer,
  parseJson,
  projectCapabilities,
  type Row,
} from "../admin-row-values.js";
import {
  cleanupRunningSql,
  decodeEnvironmentLifecycle,
} from "../environment-lifecycle-facts.js";
import { SQLiteEngineDeploymentStore } from "./engine-deployment-store.js";

const nativeDockerRegistration = `(c.backend_kind<>'docker' OR EXISTS(
  SELECT 1 FROM host_enrollments e WHERE e.id=r.provider_endpoint_id AND e.machine_id=m.id
    AND e.host_identity IS NOT NULL AND (
      (r.endpoint_ref LIKE 'ssh://%' AND json_extract(r.config_json,'$.transport')='ssh'
       AND e.host_identity=json_extract(r.config_json,'$.attachment.identity'))
      OR (r.endpoint_ref='device://'||e.id AND json_extract(r.config_json,'$.transport')='device'
       AND e.device_credential_hash IS NOT NULL)
    )
))`;

type DependencyEntry = MachineDependencyView["dependencyTree"][number];
type OsRuntime = Extract<DependencyEntry["runtime"], { kind: "os" }>;

interface MachineInventoryPlatform {
  readonly id: string;
  readonly cloud_account_id: string | null;
  readonly host_os: OsRuntime["os"];
  readonly host_os_release: string | null;
  readonly architecture: OsRuntime["architecture"];
  readonly power_lifecycle: string;
  readonly observed_power: string;
  readonly device_registered: bigint;
  readonly device_enrollment_id: string | null;
  readonly device_last_seen_at_ms: bigint | null;
}

const selectInventoryPlatform = `SELECT m.id,m.host_os,m.architecture,m.power_lifecycle,m.observed_power,c.cloud_account_id,
  CASE WHEN e.device_credential_hash IS NOT NULL THEN e.id END AS device_enrollment_id,
  (e.device_credential_hash IS NOT NULL) AS device_registered,e.device_live_seen_at_ms AS device_last_seen_at_ms,
  CASE WHEN e.device_credential_hash IS NOT NULL AND e.device_last_seen_at_ms IS NOT NULL
    AND json_extract(e.snapshot_json,'$.os')=m.host_os THEN json_extract(e.snapshot_json,'$.version') END AS host_os_release
  FROM machines m LEFT JOIN public_cloud_machine_accounts c ON c.machine_id=m.id
  LEFT JOIN host_enrollments e ON e.machine_id=m.id`;

interface AllocationInventoryRow extends Row {
  readonly id: string;
  readonly node_id: string;
  readonly name: string;
  readonly environment_kind: "vm" | "container";
  readonly guest_os: OsRuntime["os"];
  readonly guest_os_release: string | null;
  readonly platform_ubuntu: number | bigint;
  readonly architecture: OsRuntime["architecture"];
}

interface AllocationNodeProjection {
  readonly name: string;
  readonly runtime?: OsRuntime;
  readonly status: ResourceNodeStatus;
}

interface TopologyEngineEvidence {
  readonly id: string;
  readonly revision_id: string | null;
  readonly retired: bigint;
  readonly device_seen_at: bigint | null;
  readonly engine_seen_at: bigint | null;
  readonly hyperv_enrollment_id: string | null;
}

// A Windows role report is only evidence for the Hyper-V runtime already
// verified on that device. Presence of an installed role alone is insufficient.
const selectTopologyEngineEvidence = `SELECT n.id,c.current_revision_id AS revision_id,
    EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||n.id AND o.state='succeeded') AS retired,
    e.device_live_seen_at_ms AS device_seen_at,
    CASE WHEN ri.backend_kind='hyperv' THEN e.id END AS hyperv_enrollment_id,
    CASE WHEN ri.backend_kind='docker' AND EXISTS(SELECT 1 FROM json_each(e.snapshot_json,'$.dockerEngines') report
      WHERE json_extract(report.value,'$.nativeId')=ri.native_id)
      THEN json_extract(e.snapshot_json,'$.enginesObservedAtMs')
      WHEN ri.backend_kind='hyperv' AND e.id IS NOT NULL
        AND json_type(r.evidence_json,'$.available')='true'
        AND json_extract(r.evidence_json,'$.nativeRuntimeNamespaceId')=ri.native_id
        AND json_extract(e.snapshot_json,'$.hypervRole')='enabled'
      THEN json_extract(e.snapshot_json,'$.hypervObservedAtMs')
    END AS engine_seen_at
  FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id
  LEFT JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind=n.backend_kind
    AND c.runtime_identity_id=ri.id AND c.backend_kind=ri.backend_kind
  LEFT JOIN provider_connection_revisions r ON c.enabled=1 AND r.id=c.current_revision_id
    AND r.connection_id=c.id AND r.verified_runtime_identity_id=ri.id
  LEFT JOIN host_enrollments e ON r.endpoint_ref='device://'||e.id AND e.id=r.provider_endpoint_id
    AND e.device_credential_hash IS NOT NULL AND e.machine_id=n.machine_id
  WHERE n.machine_id=?`;

const selectAllocationInventory = `SELECT a.id,a.node_id,a.generation,a.control_version,
  a.desired_state,a.observed_state,a.cleanup_status,a.manifest_complete,
  ${cleanupRunningSql} AS cleanup_running,b.release_requested_at_ms,
  ia.environment_kind,ia.guest_os,ia.architecture,i.name,b.allocation_id IS NOT NULL AS platform_ubuntu,
  (SELECT json_extract(o.result_json,'$.guestOsRelease') FROM operations o
     WHERE o.allocation_id=a.id AND o.kind='allocation.provision' AND o.generation=a.generation
       AND o.state='succeeded' ORDER BY o.updated_at_ms DESC,o.id LIMIT 1) AS guest_os_release,
  (SELECT o.state FROM operations o WHERE o.allocation_id=a.id
     AND o.kind='allocation.provision' AND o.generation=a.generation
     AND o.control_version=a.control_version ORDER BY o.updated_at_ms DESC,o.id LIMIT 1) AS provision_state
  FROM allocations a JOIN image_artifacts ia ON ia.id=a.image_artifact_id
  JOIN image_versions iv ON iv.id=ia.image_version_id JOIN images i ON i.id=iv.image_id
  LEFT JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
  WHERE a.machine_id=? AND a.id IN (SELECT value FROM json_each(?))`;

export class SQLiteMachineNodeStore
  implements MachineInventoryStore, NodeInventoryStore
{
  private readonly dockerQualification = new DockerCapabilityQualification();

  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
    private readonly vmRuntime?: {
      channelState(
        enrollmentId: string,
        backend: "hyperv",
      ): "ready" | "offline" | "driver_unavailable";
    },
  ) {}
  async getInstallation(): Promise<AdminInstallationView | undefined> {
    const row = await this.db.get<Row>(
      "SELECT i.installation_id,i.controller_epoch,r.id AS revision_id,r.revision,r.management_deny_rules_json,r.reason FROM installations i LEFT JOIN platform_network_deny_revisions r ON r.id=i.current_network_deny_revision_id WHERE i.singleton=1",
    );
    if (!row) return undefined;
    const rules: unknown = JSON.parse(String(row.management_deny_rules_json));
    if (!Array.isArray(rules)) {
      throw new TypeError("Stored management deny rules must be an array");
    }
    const revision =
      row.revision_id === null
        ? null
        : {
            revisionId: String(row.revision_id),
            revision: integer(row.revision),
            managementDenyRules: rules,
            reason: String(row.reason),
          };
    return {
      installationId: String(row.installation_id),
      controllerEpoch: integer(row.controller_epoch),
      platformNetworkDeny: revision,
    };
  }
  async listNodes(): Promise<readonly AdminNodeView[]> {
    const rows = await this.db.all<Row>(
      "SELECT id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,observed_at_ms,version,(SELECT json_set(safe_details_json,'$.observedAtMs',occurred_at_ms) FROM audit_entries WHERE action='node.docker_observation' AND target_id=nodes.id ORDER BY id DESC LIMIT 1) AS observation_failure FROM nodes ORDER BY created_at_ms",
    );
    const now = this.now();
    return rows.map((r): AdminNodeView => {
      const observationFailure: unknown =
        r.observed_health === "healthy" || !r.observation_failure
          ? null
          : JSON.parse(String(r.observation_failure));
      if (
        observationFailure !== null &&
        (typeof observationFailure !== "object" ||
          Array.isArray(observationFailure))
      ) {
        throw new TypeError(
          "Stored node observation failure must be an object",
        );
      }
      return {
        id: String(r.id),
        machineId: String(r.machine_id),
        name: String(r.name),
        backendKind: nodeBackendKind(r.backend_kind),
        providerConnectionId: String(r.provider_connection_id),
        runtimeIdentityId: String(r.runtime_identity_id),
        poolId: String(r.pool_id),
        admission: admissionState(r.admission),
        observedHealth: isNodeObservationFresh(
          r.observed_at_ms === null ? null : integer(r.observed_at_ms),
          now,
        )
          ? nodeHealth(r.observed_health)
          : "unknown",
        observationFailure: observationFailure as Readonly<
          Record<string, unknown>
        > | null,
        capabilities: projectCapabilities(String(r.capabilities_json), now),
        observedAtMs:
          r.observed_at_ms === null ? null : integer(r.observed_at_ms),
        version: integer(r.version),
      };
    });
  }
  async listMachineDependencies(): Promise<readonly MachineDependencyView[]> {
    const rows = await this.db.all<MachineInventoryPlatform>(
      `${selectInventoryPlatform} WHERE NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id AND r.retired_at_ms IS NOT NULL)
        ORDER BY m.created_at_ms,m.id`,
    );
    const now = this.now();
    return Promise.all(
      rows.map(async (row) =>
        this.projectInventory(
          await loadMachineAdmission(this.db, row.id, now),
          now,
          row,
        ),
      ),
    );
  }

  /**
   * Adds read-only platform facts without expanding the admission write fence.
   * @param snapshot - Admission and dependency facts for one registered machine.
   * @param now - Observation time for the dependency view.
   * @param inventory - Registered host platform when already loaded by the list.
   * @returns The inventory view with OS and Docker facts.
   */
  private async projectInventory(
    snapshot: MachineAdmissionSnapshot,
    now: number,
    inventory?: MachineInventoryPlatform,
  ) {
    const platform =
      inventory ??
      (await this.db.get<MachineInventoryPlatform>(
        `${selectInventoryPlatform} WHERE m.id=?`,
        [snapshot.context.machineId],
      ));
    if (!platform) throw new ApplicationError("not_found");
    const ids = snapshot.context.allocations.map((allocation) => allocation.id);
    const [rows, deployment, topology] = await Promise.all([
      ids.length
        ? this.db.all<AllocationInventoryRow>(selectAllocationInventory, [
            platform.id,
            JSON.stringify(ids),
          ])
        : [],
      new SQLiteEngineDeploymentStore(this.db).status(platform.id),
      this.db.all<TopologyEngineEvidence>(selectTopologyEngineEvidence, [
        platform.id,
      ]),
    ]);
    return projectMachine(
      snapshot,
      now,
      platform,
      rows,
      deployment,
      topology.map((entry) =>
        entry.hyperv_enrollment_id &&
        this.vmRuntime?.channelState(entry.hyperv_enrollment_id, "hyperv") !==
          "ready"
          ? { ...entry, engine_seen_at: null }
          : entry,
      ),
      this.now(),
    );
  }

  async updateBudget(
    input: MachineBudgetCommand,
  ): Promise<MachineBudgetReceipt> {
    const now = this.now();
    const snapshot = await loadMachineAdmission(this.db, input.machineId, now);
    const machine = snapshot.data.machine!;
    if (machine.version !== input.expectedVersion)
      throw new ApplicationError("conflict");
    const root = snapshot.context.pools.find(
      (pool) => pool.parentAllocationId === null,
    );
    if (!root) throw new ApplicationError("not_found");
    const { systemReserve, budget } = input;
    const columns = {
      cpuMillis: "cpu_millis",
      memoryMiB: "memory_mib",
      scratchMiB: "scratch_mib",
    } as const;
    const increased = resourceKeys.filter(
      (key) => systemReserve[key] > root.reserve[key],
    );
    const checks: string[] = [];
    const limits: (number | string | null)[] = [];
    for (const key of increased) {
      const used = snapshot.context.claims
        .filter(
          (claim) => claim.poolId === root.id && claim.state !== "released",
        )
        .reduce((total, claim) => total + claim.resources[key], 0);
      if (used + systemReserve[key] > root.capacity[key])
        throw new ApplicationError("invalid_request");

      const column = columns[key];
      checks.push(`? + (SELECT coalesce(sum(c.${column}),0) FROM capacity_claims c
        WHERE c.pool_id=capacity_pools.id AND c.state<>'released')
        <= min(?,total_${column})`);
      limits.push(systemReserve[key], root.capacity[key]);
    }
    if (increased.length > 0) {
      checks.push(`(SELECT json_object('logicalCpu',json_extract(snapshot_json,'$.logicalCpu'),
        'memoryMiB',json_extract(snapshot_json,'$.memoryMiB')) FROM host_enrollments e
        WHERE e.machine_id=capacity_pools.machine_id AND e.device_credential_hash IS NOT NULL) IS ?`);
      limits.push(
        snapshot.data.device
          ? JSON.stringify(snapshot.data.device.inventory)
          : null,
      );
    }
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: "UPDATE machines SET management_json=json_set(management_json,'$.budget',json(?)),version=version+1,updated_at_ms=? WHERE id=? AND version=?",
          params: [
            JSON.stringify(budget),
            now,
            input.machineId,
            input.expectedVersion,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE capacity_pools
            SET system_cpu_millis=?,system_memory_mib=?,system_scratch_mib=?,version=version+1,updated_at_ms=?
            WHERE id=? AND machine_id=? AND parent_allocation_id IS NULL
            ${checks.length ? "AND " + checks.join(" AND ") : ""}`,
          params: [
            systemReserve.cpuMillis,
            systemReserve.memoryMiB,
            systemReserve.scratchMiB,
            now,
            root.id,
            input.machineId,
            ...limits,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'machine.budget_updated','machine',?,?,?,?)",
          params: [
            input.operatorId,
            input.machineId,
            input.requestId,
            now,
            JSON.stringify({ budget, systemReserve }),
          ],
        },
      ]);
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        throw new ApplicationError("conflict");
      throw error;
    }
    return {
      machineId: input.machineId,
      version: input.expectedVersion + 1,
      budget,
      systemReserve,
    };
  }

  async dueDockerObservations(
    now: number,
    minimumAgeMs = 45_000,
    limit = 16,
  ): Promise<readonly DockerObservationSnapshot[]> {
    const rows = await this.db.all<Row>(
      `SELECT n.id AS node_id,n.version AS node_version,n.admission,n.config_json,n.capabilities_json,n.observed_at_ms,
        n.provider_connection_id,n.runtime_identity_id,ri.native_id AS engine_id,m.architecture,
        p.total_cpu_millis,p.total_memory_mib,p.total_scratch_mib,c.version AS connection_version,c.current_revision_id,
        r.id AS revision_id,r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,r.verified_runtime_identity_id
       FROM nodes n
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='docker'
       JOIN machines m ON m.id=n.machine_id
       JOIN capacity_pools p ON p.id=n.pool_id
       JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1
       JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
         AND r.verified_runtime_identity_id=n.runtime_identity_id
       WHERE n.backend_kind='docker' AND n.admission='enabled'
         AND json_extract(n.config_json,'$.executionMode')='docker'
         AND (n.observed_at_ms IS NULL OR n.observed_at_ms<=?)
       ORDER BY n.updated_at_ms,n.observed_at_ms,n.id LIMIT ?`,
      [now - minimumAgeMs, limit],
    );
    return rows.map((row) => ({
      nodeId: String(row.node_id),
      nodeVersion: integer(row.node_version),
      admission: String(row.admission),
      configJson: String(row.config_json),
      capabilitiesJson: String(row.capabilities_json),
      observedAtMs:
        row.observed_at_ms === null ? null : integer(row.observed_at_ms),
      connectionId: String(row.provider_connection_id),
      connectionVersion: integer(row.connection_version),
      currentRevisionId: String(row.current_revision_id),
      revisionId: String(row.revision_id),
      endpointUrl: String(row.endpoint_ref),
      environmentId: String(row.provider_endpoint_id),
      apiKeyRef:
        row.secret_version_ref === null ? null : String(row.secret_version_ref),
      verifiedRuntimeIdentityId: String(row.verified_runtime_identity_id),
      runtimeIdentityId: String(row.runtime_identity_id),
      engineId: String(row.engine_id),
      architecture: String(row.architecture),
      cpuMillis: integer(row.total_cpu_millis),
      memoryMiB: integer(row.total_memory_mib),
      scratchMiB: integer(row.total_scratch_mib),
    }));
  }
  async dueTartObservations(
    now: number,
    minimumAgeMs = 45_000,
    limit = 16,
  ): Promise<readonly TartObservationSnapshot[]> {
    const rows = await this.db.all<Row>(
      `SELECT n.id AS node_id,n.version AS node_version,n.config_json,n.capabilities_json,n.observed_at_ms,
        n.provider_connection_id,n.runtime_identity_id,ri.native_id AS native_namespace_id,m.architecture,m.host_os,
        p.total_cpu_millis,p.total_memory_mib,c.version AS connection_version,c.current_revision_id,
        r.id AS revision_id,r.verified_runtime_identity_id,i.installation_id
       FROM nodes n
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='tart'
       JOIN machines m ON m.id=n.machine_id
       JOIN capacity_pools p ON p.id=n.pool_id
       JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.backend_kind='tart'
       JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
         AND r.verified_runtime_identity_id=n.runtime_identity_id
       JOIN installations i ON i.singleton=1
       WHERE n.backend_kind='tart' AND n.admission='enabled'
         AND json_extract(n.config_json,'$.executionMode')='tart'
         AND (n.observed_at_ms IS NULL OR n.observed_at_ms<=?)
       ORDER BY n.updated_at_ms,n.observed_at_ms,n.id LIMIT ?`,
      [now - minimumAgeMs, limit],
    );
    return rows.map((row) => {
      const capabilitiesJson = String(row.capabilities_json);
      let capability: unknown;
      try {
        capability = parseJson(capabilitiesJson);
      } catch {
        // Keep the original bytes for the write fence. Inventory treats missing facts as expired.
      }
      return {
        nodeId: String(row.node_id),
        nodeVersion: integer(row.node_version),
        configJson: String(row.config_json),
        capabilitiesJson,
        capability,
        observedAtMs:
          row.observed_at_ms === null ? null : integer(row.observed_at_ms),
        connectionId: String(row.provider_connection_id),
        connectionVersion: integer(row.connection_version),
        currentRevisionId: String(row.current_revision_id),
        revisionId: String(row.revision_id),
        verifiedRuntimeIdentityId: String(row.verified_runtime_identity_id),
        runtimeIdentityId: String(row.runtime_identity_id),
        nativeNamespaceId: String(row.native_namespace_id),
        installationId: String(row.installation_id),
        architecture: String(row.architecture),
        hostOs: String(row.host_os),
        cpuMillis: integer(row.total_cpu_millis),
        memoryMiB: integer(row.total_memory_mib),
      };
    });
  }
  async recordTartObservation(
    snapshot: TartObservationSnapshot,
    result: "healthy" | "degraded" | "unknown",
    observedAtMs?: number,
  ): Promise<boolean> {
    const time = this.now();
    const changes = await this.db.run(
      `UPDATE nodes SET observed_health=?,observed_at_ms=CASE WHEN ?='healthy' THEN ? ELSE observed_at_ms END,updated_at_ms=?
       WHERE id=? AND version=? AND backend_kind='tart' AND admission='enabled'
         AND config_json=? AND capabilities_json=? AND observed_at_ms IS ?
         AND provider_connection_id=? AND runtime_identity_id=?
         AND EXISTS(SELECT 1 FROM machines m JOIN capacity_pools p ON p.id=nodes.pool_id
           WHERE m.id=nodes.machine_id AND m.architecture=? AND m.host_os=?
             AND p.total_cpu_millis=? AND p.total_memory_mib=?)
         AND EXISTS(
           SELECT 1 FROM runtime_identities ri JOIN provider_connections c
             ON c.runtime_identity_id=ri.id AND c.id=nodes.provider_connection_id
           JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
           WHERE ri.id=nodes.runtime_identity_id AND ri.backend_kind='tart'
             AND ri.native_id=? AND c.enabled=1 AND c.backend_kind='tart' AND c.version=?
             AND c.current_revision_id=? AND r.id=?
             AND r.verified_runtime_identity_id=nodes.runtime_identity_id
         )`,
      [
        result,
        result,
        observedAtMs ?? null,
        time,
        snapshot.nodeId,
        snapshot.nodeVersion,
        snapshot.configJson,
        snapshot.capabilitiesJson,
        snapshot.observedAtMs,
        snapshot.connectionId,
        snapshot.runtimeIdentityId,
        snapshot.architecture,
        snapshot.hostOs,
        snapshot.cpuMillis,
        snapshot.memoryMiB,
        snapshot.nativeNamespaceId,
        snapshot.connectionVersion,
        snapshot.currentRevisionId,
        snapshot.revisionId,
      ],
    );
    return changes.changes === 1n;
  }
  async recordDockerObservation(
    snapshot: DockerObservationSnapshot,
    result: "healthy" | "degraded" | "unknown",
    observedAtMs?: number,
    failure?: DockerFailure,
  ): Promise<boolean> {
    const time = this.now();
    const changes = await this.db.run(
      `UPDATE nodes SET observed_health=?,observed_at_ms=CASE WHEN ?='healthy' THEN ? ELSE observed_at_ms END,updated_at_ms=?
       WHERE id=? AND version=? AND admission='enabled' AND config_json=? AND capabilities_json=? AND observed_at_ms IS ?
         AND provider_connection_id=? AND runtime_identity_id=?
         AND EXISTS(
           SELECT 1 FROM provider_connections c JOIN provider_connection_revisions r
             ON r.id=c.current_revision_id AND r.connection_id=c.id
           WHERE c.id=nodes.provider_connection_id AND c.enabled=1 AND c.version=? AND c.current_revision_id=?
             AND c.runtime_identity_id=nodes.runtime_identity_id AND r.id=?
             AND r.verified_runtime_identity_id=nodes.runtime_identity_id
             AND r.endpoint_ref=? AND r.provider_endpoint_id=? AND r.secret_version_ref IS ?
         )`,
      [
        result,
        result,
        observedAtMs ?? null,
        time,
        snapshot.nodeId,
        snapshot.nodeVersion,
        snapshot.configJson,
        snapshot.capabilitiesJson,
        snapshot.observedAtMs,
        snapshot.connectionId,
        snapshot.runtimeIdentityId,
        snapshot.connectionVersion,
        snapshot.currentRevisionId,
        snapshot.revisionId,
        snapshot.endpointUrl,
        snapshot.environmentId,
        snapshot.apiKeyRef,
      ],
    );
    if (changes.changes !== 1n) return false;
    // Diagnostics never roll back the actual health observation. A failed
    // audit write still reaches the existing background error reporting lane.
    if (failure) {
      const details = JSON.stringify(failure);
      await this.db.run(
        "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) SELECT 'controller','controller','node.docker_observation','node',?,?,?,? WHERE COALESCE((SELECT safe_details_json FROM audit_entries WHERE action='node.docker_observation' AND target_id=? ORDER BY id DESC LIMIT 1),'null')<>?",
        [
          snapshot.nodeId,
          randomUUID(),
          time,
          details,
          snapshot.nodeId,
          details,
        ],
      );
    }
    return true;
  }
  async createMachine(input: CreateMachineCommand): Promise<MachineReceipt> {
    const id = input.id ?? randomUUID(),
      poolId = randomUUID(),
      time = this.now();
    if (
      !input.name.trim() ||
      input.capacity.cpuMillis < 1 ||
      input.capacity.memoryMiB < 1 ||
      input.capacity.scratchMiB < 0 ||
      !Object.values(input.capacity).every(Number.isSafeInteger)
    )
      throw new RangeError("Invalid conservative machine budget");
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,admission,desired_power,observed_power,power_lifecycle,capabilities_json,management_json,created_at_ms,updated_at_ms) VALUES(?,?,'local','shared',?,?,'disabled','on','unknown','unknown','{}','{}',?,?)",
        params: [id, input.name, input.hostOs, input.architecture, time, time],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?)",
        params: [
          poolId,
          id,
          input.capacity.cpuMillis,
          input.capacity.memoryMiB,
          input.capacity.scratchMiB,
          time,
          time,
        ],
      },
      {
        kind: "run" as const,
        sql: "INSERT INTO holds(id,machine_id,kind,reason,created_by_consumer_id,created_at_ms) VALUES(?,?,'infrastructure','External always-on Docker base runtime dependency',?,?)",
        params: [randomUUID(), id, input.operatorId, time],
      },
    ]);
    return {
      id,
      poolId,
      admission: "disabled",
      observedPower: "unknown",
      offline: false,
      capacity: input.capacity,
    };
  }
  async renameMachine(
    machineId: string,
    name: string,
  ): Promise<MachineRenameReceipt | undefined> {
    // The display alias is outside the operational version and observation timestamps.
    return this.db.get<{ machineId: string; name: string }>(
      "UPDATE machines SET name=? WHERE id=? RETURNING id AS machineId,name",
      [name, machineId],
    );
  }
  async setMachineUsageMode(
    machineId: string,
    usageMode: MachineUsageMode,
  ): Promise<MachineUsageModeReceipt | undefined> {
    return this.db.get<MachineUsageModeReceipt>(
      `UPDATE machines SET version=version+(usage_mode<>?),
         updated_at_ms=CASE WHEN usage_mode<>? THEN ? ELSE updated_at_ms END,usage_mode=?
       WHERE id=? AND source='local'
         AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=machines.id AND r.retired_at_ms IS NOT NULL)
       RETURNING id AS machineId,usage_mode AS usageMode`,
      [usageMode, usageMode, this.now(), usageMode, machineId],
    );
  }
  async registrationTarget(
    request: RegisterInventoryNode,
  ): Promise<NodeRegistrationTarget | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      `SELECT m.version AS machine_version,m.architecture,m.host_os,
              p.id AS pool_id,p.version AS pool_version,p.total_cpu_millis,p.total_memory_mib,p.total_scratch_mib,
              c.backend_kind,c.version AS connection_version,c.runtime_identity_id,c.current_revision_id,
              r.provider_endpoint_id,r.evidence_json,ri.native_id
         FROM machines m JOIN capacity_pools p ON p.machine_id=m.id AND p.parent_allocation_id IS NULL
         JOIN provider_connections c ON c.id=? AND c.enabled=1
         JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
           AND r.verified_runtime_identity_id=c.runtime_identity_id
         JOIN runtime_identities ri ON ri.id=c.runtime_identity_id AND ri.backend_kind=c.backend_kind
        WHERE m.id=? AND (m.admission='disabled' AND ? IS NULL OR EXISTS(
          SELECT 1 FROM host_enrollments e WHERE e.machine_id=m.id AND e.host_identity=?
            AND e.device_credential_hash IS NOT NULL AND e.snapshot_json IS NOT NULL
        ))
          AND NOT EXISTS (
            SELECT 1 FROM hyperv_ubuntu_bases b
            JOIN allocations parent ON parent.id=b.allocation_id AND parent.cleanup_status<>'complete'
            JOIN operations provision ON provision.allocation_id=b.allocation_id
              AND provision.kind='allocation.provision' AND provision.state='succeeded'
            WHERE ri.native_kind='docker_engine' AND ri.native_id=json_extract(provision.result_json,'$.infrastructure.engineId')
          )
          AND ${nativeDockerRegistration}`,
      [
        request.connectionId,
        request.machineId,
        request.expectedHostIdentity ?? null,
        request.expectedHostIdentity ?? null,
      ],
    );
    if (!row) return undefined;
    const provider: unknown = row.backend_kind;
    if (provider !== "docker" && provider !== "tart" && provider !== "hyperv")
      throw new TypeError("Unexpected Provider for Node registration");
    return {
      machineVersion: integer(row.machine_version),
      hostOs: String(row.host_os),
      architecture: String(row.architecture),
      poolId: String(row.pool_id),
      poolVersion: integer(row.pool_version),
      capacity: {
        cpuMillis: integer(row.total_cpu_millis),
        memoryMiB: integer(row.total_memory_mib),
        scratchMiB: integer(row.total_scratch_mib),
      },
      provider,
      connectionVersion: integer(row.connection_version),
      connectionRevisionId: String(row.current_revision_id),
      runtimeIdentityId: String(row.runtime_identity_id),
      nativeId: String(row.native_id),
      providerEndpointId: String(row.provider_endpoint_id),
      hardware: registrationHardware(
        provider,
        String(row.native_id),
        parseJson(String(row.evidence_json)),
      ),
    };
  }

  async registrationOperator(
    operatorId: string,
  ): Promise<NodeRegistrationOperator | undefined> {
    const operator: Row | undefined = await this.db.get<Row>(
      "SELECT authorization_json,version FROM consumers WHERE id=? AND status='active'",
      [operatorId],
    );
    return operator
      ? {
          version: integer(operator.version),
          authorization: parseJson(String(operator.authorization_json)),
        }
      : undefined;
  }

  async commitRegistration(decision: NodeRegistrationDecision): Promise<void> {
    const {
      id,
      request,
      target,
      operatorVersion,
      nodeAuthorization,
      holdReason,
      config,
      now,
    }: NodeRegistrationDecision = decision;
    const statements: import("../protocol.js").Statement[] = [
      {
        kind: "run",
        sql: `INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,config_json,created_at_ms,updated_at_ms)
              SELECT ?,m.id,?,c.backend_kind,c.id,c.runtime_identity_id,p.id,'disabled','unknown','{}',?,?,?
               FROM machines m JOIN capacity_pools p ON p.machine_id=m.id AND p.parent_allocation_id IS NULL
               JOIN provider_connections c ON c.id=? AND c.enabled=1
               JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
                 AND r.verified_runtime_identity_id=c.runtime_identity_id
               JOIN runtime_identities ri ON ri.id=c.runtime_identity_id AND ri.backend_kind=c.backend_kind
              WHERE m.id=? AND (m.admission='disabled' AND ? IS NULL OR EXISTS(
          SELECT 1 FROM host_enrollments e WHERE e.machine_id=m.id AND e.host_identity=?
            AND e.device_credential_hash IS NOT NULL AND e.snapshot_json IS NOT NULL
        ))
          AND ${nativeDockerRegistration} AND m.version=? AND m.host_os=? AND m.architecture=?
                AND p.id=? AND p.version=? AND p.total_cpu_millis=? AND p.total_memory_mib=? AND p.total_scratch_mib=?
                AND c.version=? AND r.id=? AND c.backend_kind=? AND ri.id=? AND ri.native_id=? AND r.provider_endpoint_id=?
                AND EXISTS(SELECT 1 FROM consumers o WHERE o.id=? AND o.version=? AND o.status='active')`,
        params: [
          id,
          request.name,
          JSON.stringify(config),
          now,
          now,
          request.connectionId,
          request.machineId,
          request.expectedHostIdentity ?? null,
          request.expectedHostIdentity ?? null,
          target.machineVersion,
          target.hostOs,
          target.architecture,
          target.poolId,
          target.poolVersion,
          target.capacity.cpuMillis,
          target.capacity.memoryMiB,
          target.capacity.scratchMiB,
          target.connectionVersion,
          target.connectionRevisionId,
          target.provider,
          target.runtimeIdentityId,
          target.nativeId,
          target.providerEndpointId,
          request.operatorId,
          operatorVersion,
        ],
        expectChanges: 1,
      },
    ];
    if (holdReason !== null)
      statements.push({
        kind: "run",
        sql: "INSERT INTO holds(id,machine_id,kind,reason,created_by_consumer_id,created_at_ms) VALUES(?,?,'unmanaged_work',?,?,?)",
        params: [
          randomUUID(),
          request.machineId,
          holdReason,
          request.operatorId,
          now,
        ],
        expectChanges: 1,
      });
    if (nodeAuthorization !== null)
      statements.push({
        kind: "run",
        sql: "UPDATE consumers SET authorization_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND status='active'",
        params: [
          JSON.stringify(nodeAuthorization),
          now,
          request.operatorId,
          operatorVersion,
        ],
        expectChanges: 1,
      });
    await this.db.batchTransaction(statements);
  }

  async engineStorageTarget(nodeId: string) {
    const row = await this.db.get<{
      installation_id: string;
      runtime_identity_id: string;
      connection_revision_id: string;
      backend_kind: AdminNodeView["backendKind"];
      native_id: string;
      config_json: string;
    }>(
      `SELECT n.runtime_identity_id,n.config_json,n.backend_kind,ri.native_id,cr.id AS connection_revision_id,
         (SELECT installation_id FROM installations WHERE singleton=1) AS installation_id
       FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
       JOIN provider_connection_revisions cr ON cr.id=pc.current_revision_id
         AND cr.verified_runtime_identity_id=n.runtime_identity_id WHERE n.id=?`,
      [nodeId],
    );
    if (!row) return undefined;
    return {
      installationId: row.installation_id,
      nodeId,
      runtimeIdentityId: row.runtime_identity_id,
      connectionRevisionId: row.connection_revision_id,
      backendKind: row.backend_kind,
      nativeEngineId: row.native_id,
      config: parseJson(row.config_json) as Record<string, unknown>,
    };
  }

  async configureEngineStorage(
    target: RuntimeFactsRequest,
    change: VerifiedEngineStorageUpdate,
    actor: string,
    requestId: string,
  ) {
    const row = await this.db.get<{ id: string; storage: string | null }>(
      `SELECT ri.id,ri.engine_storage_json AS storage FROM nodes n
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id WHERE n.id=? AND ri.id=?`,
      [target.nodeId, target.runtimeIdentityId],
    );
    if (!row) throw new ApplicationError("conflict");
    const current =
      row.storage === null
        ? null
        : EngineStorageRevisionSchema.parse(JSON.parse(row.storage));
    if ((current?.revisionId ?? null) !== change.expectedRevisionId)
      throw new ApplicationError("conflict");
    const next = reviseEngineStorage(current, change, randomUUID);
    if (next === current) return current;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE runtime_identities SET engine_storage_json=? WHERE id=? AND engine_storage_json IS ?
          AND EXISTS(SELECT 1 FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id
            WHERE n.id=? AND n.runtime_identity_id=runtime_identities.id AND pc.enabled=1
              AND pc.current_revision_id=? AND json(n.config_json)=json(?))`,
        params: [
          JSON.stringify(next),
          row.id,
          row.storage,
          target.nodeId,
          target.connectionRevisionId,
          JSON.stringify(target.config),
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET capabilities_json=json_remove(capabilities_json,'$.checkoutProviderRegistration'),version=version+1,updated_at_ms=? WHERE runtime_identity_id=? AND json_type(capabilities_json,'$.checkoutProviderRegistration') IS NOT NULL",
        params: [this.now(), row.id],
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'engine.storage_configured','engine',?,?,?,?)",
        params: [
          actor,
          row.id,
          requestId,
          this.now(),
          JSON.stringify({ revisionId: next.revisionId, kind: next.kind }),
        ],
      },
    ]);
    return next;
  }

  async configureRuntime(
    input: NodeRuntimeConfigCommand,
  ): Promise<NodeRuntimeConfigReceipt> {
    const node = await this.db.get<Row>(
      "SELECT n.machine_id,n.runtime_identity_id,n.backend_kind,n.config_json,n.version,r.native_id FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='docker' AND n.admission='disabled'",
      [input.nodeId],
    );
    if (!node) throw new ApplicationError("not_found");
    if (Number(node.version) !== input.expectedVersion)
      throw new StorageError("STORAGE_CAS_FAILED", "Node version conflict");
    const oldConfig = parseJson(String(node.config_json)) as Record<
      string,
      unknown
    >;
    const changed =
      canonicalJson(oldConfig.runtimeProfile ?? {}) !==
      canonicalJson(input.config);
    const time = this.now();
    const config = {
      ...oldConfig,
      executionMode: "docker",
      runtimeProfile: input.config,
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE nodes SET config_json=?,capabilities_json=CASE WHEN ? THEN json_remove(capabilities_json,'$.manualReport','$.checkoutProviderRegistration') ELSE capabilities_json END,observed_health=CASE WHEN ? THEN 'unknown' ELSE observed_health END,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled'",
        params: [
          JSON.stringify(config),
          changed ? 1 : 0,
          changed ? 1 : 0,
          time,
          input.nodeId,
          input.expectedVersion,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'node.runtime_configured','node',?,?,?,?)",
        params: [
          input.operatorId,
          input.nodeId,
          input.requestId,
          time,
          JSON.stringify({
            runtimeAgentId: (
              input.config.runtimeAgent as Record<string, unknown>
            ).id,
            accessHost: input.config.accessHost,
            managementDenyRevisionId: input.config.managementDenyRevisionId,
          }),
        ],
      },
    ]);
    return {
      nodeId: input.nodeId,
      runtimeConfigured: true,
      admission: "disabled",
      version: input.expectedVersion + 1,
    };
  }

  async configureTartRuntime(
    input: TartNodeRuntimeConfigCommand,
  ): Promise<NodeRuntimeConfigReceipt> {
    const node = await this.db.get<Row>(
      "SELECT n.config_json,n.version,r.native_id FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='tart' AND n.admission='disabled'",
      [input.nodeId],
    );
    if (!node) throw new ApplicationError("not_found");
    if (Number(node.version) !== input.expectedVersion)
      throw new StorageError("STORAGE_CAS_FAILED", "Node version conflict");
    const time = this.now();
    const config = {
      ...parseJson(String(node.config_json)),
      executionMode: "tart",
      runtimeProfile: input.config,
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE nodes SET capabilities_json=CASE WHEN json(config_json)<>json(?) THEN json_remove(capabilities_json,'$.checkoutProviderRegistration') ELSE capabilities_json END,config_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled' AND backend_kind='tart' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=?)",
        params: [
          JSON.stringify(config),
          JSON.stringify(config),
          time,
          input.nodeId,
          input.expectedVersion,
          String(node.native_id),
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'node.runtime_configured','node',?,?,?,?)",
        params: [
          input.operatorId,
          input.nodeId,
          input.requestId,
          time,
          JSON.stringify({
            backendKind: "tart",
            runtimeAgentId: input.config.runtimeAgent.id,
            managementDenyRevisionId: input.config.managementDenyRevisionId,
          }),
        ],
      },
    ]);
    return {
      nodeId: input.nodeId,
      runtimeConfigured: true,
      admission: "disabled",
      version: input.expectedVersion + 1,
    };
  }

  async tartAttestationTarget(
    nodeId: string,
  ): Promise<TartAttestationTarget | undefined> {
    const row = await this.db.get<Row>(
      "SELECT n.runtime_identity_id,n.config_json,n.version,pc.current_revision_id,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='tart' WHERE n.id=? AND n.backend_kind='tart' AND n.admission='disabled'",
      [nodeId],
    );
    if (
      !row ||
      typeof row.runtime_identity_id !== "string" ||
      typeof row.current_revision_id !== "string" ||
      typeof row.installation_id !== "string" ||
      typeof row.config_json !== "string"
    ) {
      return undefined;
    }
    return {
      installationId: row.installation_id,
      runtimeIdentityId: row.runtime_identity_id,
      connectionRevisionId: row.current_revision_id,
      nodeVersion: integer(row.version),
      config: parseJson(row.config_json),
    };
  }

  async attestCapabilities(
    input: DockerNodeAttestationCommand,
  ): Promise<NodeCapabilityAttestationReceipt> {
    const node = await this.db.get<Row>(
      "SELECT n.machine_id,n.runtime_identity_id,n.pool_id,n.config_json,n.capabilities_json,n.version,m.architecture,m.admission AS machine_admission,pc.current_revision_id,ri.native_id,r.evidence_json FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='docker' AND n.admission='disabled'",
      [input.nodeId],
    );
    const now = this.now(),
      validForSeconds = input.validForSeconds ?? 3600;
    if (
      !node ||
      Number(node.version) !== input.expectedVersion ||
      typeof node.current_revision_id !== "string"
    )
      throw new Error(
        "Node version changed or Node is not ready for manual capability attestation",
      );
    const providerEvidence = parseJson(String(node.evidence_json)) as Record<
      string,
      unknown
    >;
    const revisions = await this.db.all<Row>(
      `SELECT id,policy_json FROM network_profile_revisions WHERE id IN (${input.networkProfileRevisionIds.map(() => "?").join(",")})`,
      [...input.networkProfileRevisionIds],
    );
    const storageRevisions = input.storageProfileRevisionIds ?? [];
    const foundStorageRevisions = storageRevisions.length
      ? await this.db.all<Row>(
          `SELECT id FROM storage_profile_revisions WHERE id IN (${storageRevisions.map(() => "?").join(",")})`,
          storageRevisions,
        )
      : [];
    const config = parseJson(String(node.config_json)) as Record<
      string,
      unknown
    >;
    if (node.pool_id === undefined || node.pool_id === null)
      throw new Error("Node capacity pool is unavailable");
    const pool = await this.db.get<Row>(
      `SELECT CASE WHEN p.parent_allocation_id IS NULL THEN COALESCE(e.recovery_cpu_millis,p.total_cpu_millis) ELSE p.total_cpu_millis END total_cpu_millis,
         CASE WHEN p.parent_allocation_id IS NULL THEN COALESCE(e.recovery_memory_mib,p.total_memory_mib) ELSE p.total_memory_mib END total_memory_mib,
         p.total_scratch_mib
         FROM capacity_pools p LEFT JOIN host_enrollments e ON e.machine_id=p.machine_id
         WHERE p.id=?`,
      [node.pool_id],
    );
    if (!pool) throw new Error("Node capacity pool is unavailable");
    if (
      providerEvidence.transport !== "ssh" &&
      providerEvidence.transport !== "device"
    )
      throw new RangeError(
        "Docker capability attestation requires a verified native connection",
      );
    const qualification = this.dockerQualification.qualify({
      engineId: input.engineId,
      expectedEngineId: String(node.native_id),
      dockerVersion: input.dockerVersion,
      expectedDockerVersion: String(providerEvidence.dockerVersion),
      architecture: input.architecture,
      expectedArchitecture: String(node.architecture),
      checkedAt: input.checkedAt,
      now,
      validForSeconds,
      report: input.report,
      connectionRevisionId: String(node.current_revision_id),
      networkProfileRevisionIds: input.networkProfileRevisionIds,
      networkRevisions: revisions.map((revision) => ({
        id: String(revision.id),
        dockerMode: String(parseJson(String(revision.policy_json)).dockerMode),
      })),
      storageProfileRevisionIds: storageRevisions,
      foundStorageRevisionIds: foundStorageRevisions.map((revision) =>
        String(revision.id),
      ),
      runtimeConfigured:
        config.executionMode === "docker" && Boolean(config.runtimeProfile),
      capacity: {
        cpuMillis: Math.min(
          integer(pool.total_cpu_millis),
          Number(providerEvidence.cpuCount) * 1000,
        ),
        memoryMiB: Math.min(
          integer(pool.total_memory_mib),
          Math.floor(Number(providerEvidence.memoryBytes) / 1024 ** 2),
        ),
        scratchMiB: integer(pool.total_scratch_mib),
      },
    });
    const checkedAt = qualification.checkedAtMs;
    const capabilityFingerprint = qualification.capabilityFingerprint;
    const capability = await mergeCheckoutProviderAttestation(
      this.db,
      input.nodeId,
      input.expectedVersion,
      qualification.capability,
    );
    const time = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: qualifyMachineSql,
        params: [time, String(node.machine_id)],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET admission='enabled',observed_health='healthy',capabilities_json=?,observed_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=?) AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||nodes.id)",
        params: [
          JSON.stringify(capability),
          checkedAt,
          time,
          input.nodeId,
          input.expectedVersion,
          input.engineId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'node.capabilities_attested','node',?,?,?,?)",
        params: [
          input.operatorId,
          input.nodeId,
          input.requestId,
          time,
          JSON.stringify({
            engineId: input.engineId,
            capabilityFingerprint,
            reportRunId: input.report.runId,
            reportSha256: input.report.sha256,
          }),
        ],
      },
    ]);
    return {
      nodeId: input.nodeId,
      admission: "enabled",
      observedHealth: "healthy",
      capabilityFingerprint,
      offline: false,
      version: input.expectedVersion + 1,
    };
  }

  /** Projects the current Tart qualification and its atomic write fences. */
  async readTartQualificationTarget(
    nodeId: string,
    networkProfileRevisionIds: readonly string[],
  ): Promise<TartQualificationTarget | undefined> {
    const node = await this.db.get<Row>(
      "SELECT n.machine_id,n.runtime_identity_id,n.pool_id,n.config_json,n.version,n.backend_kind,m.version AS machine_version,m.architecture,m.host_os,pc.current_revision_id,ri.native_id,r.evidence_json FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id AND pc.enabled=1 JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='tart' JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='tart' AND n.admission='disabled'",
      [nodeId],
    );
    if (!node || typeof node.current_revision_id !== "string") return undefined;
    if (typeof node.pool_id !== "string")
      throw new Error("Tart Node capacity pool is unavailable");
    const pool = await this.db.get<Row>(
      "SELECT total_cpu_millis,total_memory_mib,total_scratch_mib,version FROM capacity_pools WHERE id=?",
      [node.pool_id],
    );
    if (!pool) throw new Error("Tart Node capacity pool is unavailable");
    const revisions =
      networkProfileRevisionIds.length === 0
        ? []
        : await this.db.all<Row>(
            `SELECT id FROM network_profile_revisions WHERE id IN (${networkProfileRevisionIds.map(() => "?").join(",")})`,
            networkProfileRevisionIds,
          );
    const verified = parseJson(String(node.evidence_json));
    const config = parseJson(String(node.config_json));
    return {
      machineId: String(node.machine_id),
      machineVersion: integer(node.machine_version),
      nodeVersion: integer(node.version),
      connectionRevisionId: node.current_revision_id,
      namespaceId: String(node.native_id),
      backend: String(node.backend_kind),
      executionMode: config.executionMode,
      runtimeProfileConfigured: Boolean(config.runtimeProfile),
      architecture: String(node.architecture),
      hostOs: String(node.host_os),
      verifiedNamespaceId: verified.nativeRuntimeNamespaceId,
      verifiedTartVersion: verified.tartVersion,
      poolId: node.pool_id,
      poolVersion: integer(pool.version),
      capacity: {
        cpuMillis: integer(pool.total_cpu_millis),
        memoryMiB: integer(pool.total_memory_mib),
        scratchMiB: integer(pool.total_scratch_mib),
      },
      knownNetworkRevisions: revisions.length,
    };
  }

  /** Commits Inventory's qualification with the original Node, Machine and pool fences. */
  async commitTartQualification(
    input: TartQualificationCommit,
    target: TartQualificationTarget,
    decision: TartQualificationDecision,
  ): Promise<NodeCapabilityAttestationReceipt> {
    const { reportValidBeforeMs, checkedAtMs } = decision;
    const capability = await mergeCheckoutProviderAttestation(
      this.db,
      input.nodeId,
      target.nodeVersion,
      decision.capability,
    );
    const { capabilityFingerprint } = decision.capability;
    const time = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${qualifyMachineSql} AND version=?
            AND max(?,${sqliteCurrentTimeMs})<?`,
        params: [
          time,
          target.machineId,
          target.machineVersion,
          time,
          reportValidBeforeMs,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET capabilities_json=?,admission='enabled',observed_health='healthy',observed_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled' AND backend_kind='tart' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=? AND backend_kind='tart') AND EXISTS(SELECT 1 FROM provider_connections pc WHERE pc.id=nodes.provider_connection_id AND pc.enabled=1 AND pc.runtime_identity_id=nodes.runtime_identity_id AND pc.current_revision_id=?) AND EXISTS(SELECT 1 FROM capacity_pools p WHERE p.id=nodes.pool_id AND p.id=? AND p.version=? AND p.total_cpu_millis=? AND p.total_memory_mib=? AND p.total_scratch_mib=?) AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||nodes.id)",
        params: [
          JSON.stringify(capability),
          checkedAtMs,
          time,
          input.nodeId,
          target.nodeVersion,
          input.expectedNamespaceId,
          target.connectionRevisionId,
          target.poolId,
          target.poolVersion,
          target.capacity.cpuMillis,
          target.capacity.memoryMiB,
          target.capacity.scratchMiB,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'node.capabilities_attested','node',?,?,?,?)",
        params: [
          input.operatorId,
          input.nodeId,
          input.requestId,
          time,
          JSON.stringify({
            backendKind: "tart",
            nativeNamespaceId: input.expectedNamespaceId,
            tartVersion: input.expectedTartVersion,
            templateDigest: input.templateDigest,
            capabilityFingerprint,
          }),
        ],
      },
    ]);
    return {
      nodeId: input.nodeId,
      admission: "enabled",
      observedHealth: "healthy",
      capabilityFingerprint,
      offline: false,
      version: target.nodeVersion + 1,
    };
  }
}

/**
 * Reads a display label from the recorded host or guest evidence.
 * @param value - The corresponding version field from storage.
 * @returns The short version label when the evidence contains one.
 */
function topologyRelease(value: unknown): string | undefined {
  const release = typeof value === "string" ? value.trim() : undefined;
  return release && release.length <= 160 ? release : undefined;
}

function nodeBackendKind(value: unknown): AdminNodeView["backendKind"] {
  if (value === "docker" || value === "hyperv" || value === "tart") {
    return value;
  }
  throw new TypeError("Invalid node backend kind");
}

function admissionState(value: unknown): AdminNodeView["admission"] {
  if (value === "enabled" || value === "draining" || value === "disabled") {
    return value;
  }
  throw new TypeError("Invalid node admission state");
}

function nodeHealth(value: unknown): AdminNodeView["observedHealth"] {
  if (
    value === "healthy" ||
    value === "degraded" ||
    value === "unknown" ||
    value === "lost"
  ) {
    return value;
  }
  throw new TypeError("Invalid node observation health");
}

function projectMachine(
  snapshot: MachineAdmissionSnapshot,
  now: number,
  platform: MachineInventoryPlatform,
  rows: readonly AllocationInventoryRow[],
  deployment: EngineDeploymentReceipt | null,
  topology: readonly TopologyEngineEvidence[],
  deviceObservationNow: number,
): MachineDependencyView {
  const { context, data } = snapshot,
    machine = data.machine!;
  const nodes = context.nodes.map((n) => {
    const result = evaluateMachineAdmission(context, now, n.id);
    const observed = data.nodes.find((row) => row.id === n.id)!;
    const storageConfigured = observed.storageConfigured === 1;
    const pool = context.pools.find((p) => p.id === n.poolId);
    return {
      id: n.id,
      name: engineDisplayName(n.name),
      version: observed.version,
      admission: n.admission,
      observedHealth: isNodeObservationFresh(n.observedAtMs, now)
        ? n.observedHealth
        : "unknown",
      poolId: n.poolId,
      parentAllocationId: pool?.parentAllocationId ?? null,
      dependencies: [`machine:${machine.id}`, `pool:${n.poolId}`],
      canAdmit: result.allowed && storageConfigured,
      disabledReasons: storageConfigured
        ? result.reasons
        : [engineStorageUnconfigured, ...result.reasons],
      available: result.available,
    };
  });
  const result = evaluateMachineAdmission(context, now);
  const root = context.pools.find((p) => p.parentAllocationId === null);
  const currentNodes = new Map(nodes.map((node) => [node.id, node]));
  const engineEvidence = new Map(topology.map((entry) => [entry.id, entry]));
  const heldNodes = new Set(
    context.allocations.map((allocation) => allocation.nodeId),
  );
  const activeTopologyNodes = data.nodes.filter(
    (node) =>
      engineEvidence.get(node.id)?.retired !== 1n || heldNodes.has(node.id),
  );
  const localHyperVOnline =
    machine.source === "local" &&
    platform.host_os === "windows" &&
    data.nodes.some((node) => {
      const observed = currentNodes.get(node.id);
      return (
        node.backendKind === "hyperv" &&
        Boolean(node.connectionRevisionId && node.engineId) &&
        observed?.parentAllocationId === null &&
        observed.observedHealth === "healthy"
      );
    });
  const hostStatus = new HostResourceNode({
    powerLifecycle: platform.power_lifecycle,
    observedPower: platform.observed_power,
    localHyperVOnline,
    ...(platform.device_registered === 1n
      ? {
          deviceSync: {
            nowMs: deviceObservationNow,
            lastSeenAtMs:
              platform.device_last_seen_at_ms === null
                ? null
                : integer(platform.device_last_seen_at_ms),
          },
        }
      : {}),
  }).status();
  const allocations = new Map<string, AllocationNodeProjection>();
  for (const row of rows) {
    const health = currentNodes.get(row.node_id)?.observedHealth;
    const facts = {
      lifecycle: decodeEnvironmentLifecycle(row),
      runtimeObserved: health === "healthy",
      runtimeLost: health === "lost" || health === "degraded",
      provisioningFailed: row.provision_state === "failed",
    };
    if (row.environment_kind === "vm") {
      const release =
        topologyRelease(row.guest_os_release) ??
        (row.platform_ubuntu && row.guest_os === "linux"
          ? "Ubuntu"
          : undefined);
      allocations.set(row.id, {
        name: row.name,
        runtime: {
          kind: "os",
          os: row.guest_os,
          architecture: row.architecture,
          ...(release ? { release } : {}),
        },
        status: new VirtualMachineResourceNode(facts).status(),
      });
    } else {
      allocations.set(row.id, {
        name: row.name,
        status: new ContainerResourceNode(facts).status(),
      });
    }
  }
  const hostRelease = topologyRelease(platform.host_os_release);
  const tree: DependencyEntry[] = [
    {
      key: `machine:${machine.id}`,
      parentKey: null,
      kind: "machine",
      id: machine.id,
      name: machine.name,
      purpose: null,
      claimed: result.physicalUsage,
      status: hostStatus,
      runtime: {
        kind: "os",
        os: platform.host_os,
        architecture: platform.architecture,
        ...(hostRelease ? { release: hostRelease } : {}),
      },
    },
    ...context.pools.map((p) => ({
      key: `pool:${p.id}`,
      parentKey:
        p.parentAllocationId === null
          ? `machine:${machine.id}`
          : `allocation:${p.parentAllocationId}`,
      kind: "pool" as const,
      id: p.id,
      name:
        p.parentAllocationId === null
          ? "Physical root pool"
          : "Infrastructure child pool",
      purpose: null,
      claimed: result.usage.get(p.id) ?? zeroResources(),
    })),
    ...activeTopologyNodes.map((node): DependencyEntry => {
      const runtime = HostEngine.fromBinding(node)?.describe();
      const view = currentNodes.get(node.id);
      const parentAllocationId = view?.parentAllocationId;
      const native = engineEvidence.get(node.id);
      const facts = {
        connectionVerified: runtime?.connection === "verified",
        health: view?.observedHealth ?? "unknown",
        nativeRunning:
          native !== undefined &&
          native.revision_id === node.connectionRevisionId &&
          native.engine_seen_at !== null &&
          isNodeObservationFresh(
            integer(native.engine_seen_at),
            deviceObservationNow,
          ) &&
          currentDeviceSync({
            nowMs: deviceObservationNow,
            lastSeenAtMs:
              native.device_seen_at === null
                ? null
                : integer(native.device_seen_at),
          }),
        owner: parentAllocationId
          ? allocations.get(parentAllocationId)?.status
          : hostStatus,
      };
      const status =
        runtime?.kind === "docker-engine"
          ? new DockerEngineResourceNode(
              facts,
              deployment?.nodeId === node.id ? deployment.phase : undefined,
            ).status()
          : new VirtualMachineEngineResourceNode(facts).status();
      return {
        key: `node:${node.id}`,
        parentKey: `pool:${node.poolId}`,
        kind: "node",
        id: node.id,
        name: view?.name ?? engineDisplayName(node.name),
        purpose: null,
        claimed: zeroResources(),
        runtime,
        status,
      };
    }),
    ...context.allocations.map(
      (a): DependencyEntry => ({
        key: `allocation:${a.id}`,
        parentKey: `node:${a.nodeId}`,
        kind: "allocation" as const,
        id: a.id,
        name:
          allocations.get(a.id)?.name ??
          (a.environmentKind === "vm" ? "Virtual Machine" : "Container"),
        purpose: a.purpose,
        runtime: allocations.get(a.id)?.runtime,
        status:
          allocations.get(a.id)?.status ??
          resourceNodeStatus(
            a.environmentKind === "vm" ? "virtual_machine" : "container",
            "awaiting_confirmation",
          ),
        claimed: context.claims
          .filter((c) => c.allocationId === a.id && c.state !== "released")
          .reduce(
            (sum, c) => ({
              cpuMillis: sum.cpuMillis + c.resources.cpuMillis,
              memoryMiB: sum.memoryMiB + c.resources.memoryMiB,
              scratchMiB: sum.scratchMiB + c.resources.scratchMiB,
            }),
            zeroResources(),
          ),
      }),
    ),
  ];
  if (deployment && deployment.nodeId === null) {
    const version = topologyRelease(deployment.engineVersion);
    tree.push({
      key: `node:${deployment.id}`,
      parentKey: root ? `pool:${root.id}` : `machine:${machine.id}`,
      kind: "node",
      id: deployment.id,
      name: "Docker Engine",
      purpose: null,
      claimed: zeroResources(),
      runtime: {
        kind: "docker-engine",
        provider: deployment.provider,
        connection: "unverified",
        ...(version ? { version } : {}),
      },
      status: new DockerEngineResourceNode(
        {
          connectionVerified: false,
          health: "unknown",
          owner: hostStatus,
        },
        deployment.phase,
      ).status(),
    });
  }
  return {
    machineId: machine.id,
    name: machine.name,
    source: machine.source,
    cloudAccountId:
      machine.source === "cloud" ? platform.cloud_account_id : null,
    usageMode: machine.usageMode,
    admission: machine.admission,
    version: machine.version,
    humanPresence: result.humanPresence,
    deviceBindingRequired:
      platform.device_enrollment_id === null &&
      machine.management.deviceBindingRequired === true,
    deviceEnrollmentId: platform.device_enrollment_id,
    available: result.available,
    capacity: root?.capacity ?? zeroResources(),
    systemReserve: root?.reserve ?? zeroResources(),
    budget: context.budget,
    physicalUsage: result.physicalUsage,
    workloadUsage: result.workloadUsage,
    holds: context.holds.map(({ id, kind, reason }) => ({ id, kind, reason })),
    dependencyTree: tree,
    canAdmitTenants: nodes.some((n) => n.canAdmit),
    storageAdmissionBlocker:
      machine.source === "local" && !data.storageConfigured
        ? engineStorageUnconfigured
        : null,
    disabledReasons:
      activeTopologyNodes.length === 0
        ? ["尚未接入可调度引擎"]
        : result.reasons,
    nodes,
  };
}
