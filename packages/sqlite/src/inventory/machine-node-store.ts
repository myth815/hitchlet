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
  HostEngine,
  HostResourceNode,
  InventoryNodeAdmission,
  DockerCapabilityQualification,
  VirtualMachineEngineResourceNode,
  validAttestedCapability,
  type TartQualificationDecision,
  type TartQualificationRequest,
  type TartQualificationTarget,
  type NodeRegistrationDecision,
  type NodeRegistrationOperator,
  type NodeRegistrationStore,
  type NodeRegistrationTarget,
  type RegisterInventoryNode,
} from "@hitchlet/inventory";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { registrationHardware } from "@hitchlet/inventory";
import {
  evaluateMachineAdmission,
  evaluateObservedHostAdmission,
  hasValidUnmanagedComputeConsent,
  machinePolicyUpdateReasons,
  isNodeObservationFresh,
  resourceKeys,
  zeroResources,
} from "@hitchlet/capacity";
import {
  loadMachineAdmission,
  machineAdmissionFence,
  policyContext,
  type MachineAdmissionSnapshot,
} from "../tickets/machine-admission.js";
import {
  type EngineDeploymentReceipt,
  HumanUsePolicySchema,
  type HumanUsePolicy,
  type MachineDependencyView,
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
}

const selectInventoryPlatform = `SELECT m.id,m.host_os,m.architecture,m.power_lifecycle,m.observed_power,c.cloud_account_id,
  CASE WHEN json_extract(e.snapshot_json,'$.os')=m.host_os THEN json_extract(e.snapshot_json,'$.version') END AS host_os_release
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

export class SQLiteMachineNodeStore implements NodeRegistrationStore {
  private readonly nodeAdmission = new InventoryNodeAdmission();
  private readonly dockerQualification = new DockerCapabilityQualification();

  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
  ) {}
  async getInstallation() {
    const row = await this.db.get<Row>(
      "SELECT i.installation_id,i.controller_epoch,r.id AS revision_id,r.revision,r.management_deny_rules_json,r.reason FROM installations i LEFT JOIN platform_network_deny_revisions r ON r.id=i.current_network_deny_revision_id WHERE i.singleton=1",
    );
    if (!row) return undefined;
    const revision =
      row.revision_id === null
        ? null
        : {
            revisionId: String(row.revision_id),
            revision: integer(row.revision),
            managementDenyRules: JSON.parse(
              String(row.management_deny_rules_json),
            ) as unknown,
            reason: String(row.reason),
          };
    return {
      installationId: String(row.installation_id),
      controllerEpoch: integer(row.controller_epoch),
      platformNetworkDeny: revision,
    };
  }
  async listNodes() {
    const rows = await this.db.all<Row>(
      "SELECT id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,observed_at_ms,version,(SELECT json_set(safe_details_json,'$.observedAtMs',occurred_at_ms) FROM audit_entries WHERE action='node.docker_observation' AND target_id=nodes.id ORDER BY id DESC LIMIT 1) AS observation_failure FROM nodes ORDER BY created_at_ms",
    );
    const now = this.now();
    return rows.map((r) => ({
      id: String(r.id),
      machineId: String(r.machine_id),
      name: String(r.name),
      backendKind: String(r.backend_kind),
      providerConnectionId: String(r.provider_connection_id),
      runtimeIdentityId: String(r.runtime_identity_id),
      poolId: String(r.pool_id),
      admission: String(r.admission),
      observedHealth: isNodeObservationFresh(
        r.observed_at_ms === null ? null : integer(r.observed_at_ms),
        now,
      )
        ? String(r.observed_health)
        : "unknown",
      observationFailure:
        r.observed_health === "healthy" || !r.observation_failure
          ? null
          : JSON.parse(String(r.observation_failure)),
      capabilities: projectCapabilities(String(r.capabilities_json), now),
      observedAtMs:
        r.observed_at_ms === null ? null : integer(r.observed_at_ms),
      version: integer(r.version),
    }));
  }
  async updateNodeAdmissionMode(input: {
    nodeId: string;
    expectedVersion: number;
    mode: "observed_host" | "constant_online_manual_inventory";
    reason: string;
    operatorId: string;
    requestId: string;
  }) {
    const row = await this.db.get<Row>(
      "SELECT capabilities_json,version,machine_id,admission,observed_health,observed_at_ms,backend_kind FROM nodes WHERE id=? AND admission<>'retired'",
      [input.nodeId],
    );
    if (!row) throw new ApplicationError("not_found");
    if (integer(row.version) !== input.expectedVersion)
      throw new ApplicationError("conflict");
    const capabilities = parseJson(String(row.capabilities_json)),
      time = this.now();
    const statements = [];
    if (input.mode === "observed_host") {
      const snapshot = await loadMachineAdmission(
        this.db,
        String(row.machine_id),
        time,
      );
      const admission = evaluateObservedHostAdmission(
        snapshot.context,
        time,
        input.nodeId,
      );
      const currentConnection = await this.db.get<Row>(
        "SELECT ri.native_id,pc.current_revision_id,m.architecture FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id JOIN machines m ON m.id=n.machine_id WHERE n.id=? AND pc.enabled=1 AND pc.current_revision_id IS NOT NULL",
        [input.nodeId],
      );
      const binding = this.nodeAdmission.observedHost({
        admission: String(row.admission),
        observedHealth: String(row.observed_health),
        observationFresh: isNodeObservationFresh(
          row.observed_at_ms === null ? null : integer(row.observed_at_ms),
          time,
        ),
        backend: String(row.backend_kind),
        nodePresent: snapshot.context.nodes.some(
          (node) => node.id === input.nodeId,
        ),
        capability: capabilities,
        connection: currentConnection && {
          engineId: String(currentConnection.native_id),
          revisionId: String(currentConnection.current_revision_id),
          architecture: String(currentConnection.architecture),
        },
        capacity: admission,
      });
      if (!binding) throw new ApplicationError("conflict");
      const machineFence = machineAdmissionFence(snapshot);
      statements.push(
        admission.validBeforeMs === null
          ? machineFence
          : {
              ...machineFence,
              sql: `${machineFence.sql} AND max(?,${sqliteCurrentTimeMs}) < ?`,
              params: [
                ...(machineFence.params ?? []),
                time,
                admission.validBeforeMs,
              ],
            },
      );
      statements.push({
        kind: "run" as const,
        sql: "UPDATE nodes SET version=version WHERE id=? AND EXISTS(SELECT 1 FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id JOIN provider_connection_revisions pcr ON pcr.id=pc.current_revision_id AND pcr.verified_runtime_identity_id=ri.id JOIN machines m ON m.id=n.machine_id WHERE n.id=? AND pc.enabled=1 AND pc.current_revision_id=? AND ri.native_id=? AND m.architecture=?)",
        params: [
          input.nodeId,
          input.nodeId,
          binding.revisionId,
          binding.engineId,
          binding.architecture,
        ],
        expectChanges: 1,
      });
    }
    statements.push({
      kind: "run" as const,
      sql: "UPDATE nodes SET capabilities_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND capabilities_json=? AND admission<>'retired'",
      params: [
        JSON.stringify({
          ...(capabilities as Record<string, unknown>),
          admissionMode: input.mode,
        }),
        time,
        input.nodeId,
        input.expectedVersion,
        String(row.capabilities_json),
      ],
      expectChanges: 1,
    });
    statements.push({
      kind: "run" as const,
      sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'node.admission_mode_updated','node',?,?,?,?)",
      params: [
        input.operatorId,
        input.nodeId,
        input.requestId,
        time,
        JSON.stringify({ mode: input.mode, reason: input.reason }),
      ],
    });
    try {
      await this.db.batchTransaction(statements);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "STORAGE_CAS_FAILED"
      )
        throw new ApplicationError("conflict");
      throw error;
    }
    return {
      nodeId: input.nodeId,
      version: input.expectedVersion + 1,
      mode: input.mode,
    };
  }
  async listMachineDependencies() {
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

  async machineDryRun(machineId: string) {
    const now = this.now();
    return this.projectInventory(
      await loadMachineAdmission(this.db, machineId, now),
      now,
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
    const [rows, deployment] = await Promise.all([
      ids.length
        ? this.db.all<AllocationInventoryRow>(selectAllocationInventory, [
            platform.id,
            JSON.stringify(ids),
          ])
        : [],
      new SQLiteEngineDeploymentStore(this.db).status(platform.id),
    ]);
    return projectMachine(snapshot, now, platform, rows, deployment);
  }

  async machinePolicyDryRun(input: {
    machineId: string;
    expectedVersion: number;
    policy: HumanUsePolicy;
  }) {
    const policy = HumanUsePolicySchema.parse(input.policy),
      now = this.now();
    if (!hasValidUnmanagedComputeConsent(policy, now))
      throw new ApplicationError("invalid_request");
    const snapshot = await loadMachineAdmission(this.db, input.machineId, now);
    if (snapshot.data.machine?.version !== input.expectedVersion)
      throw new ApplicationError("conflict");
    const proposed = { ...snapshot, context: policyContext(snapshot, policy) };
    const updateDisabledReasons = machinePolicyUpdateReasons(proposed.context);
    return {
      machine: await this.projectInventory(proposed, now),
      canApply: updateDisabledReasons.length === 0,
      updateDisabledReasons,
    };
  }
  async updateHumanUsePolicy(input: {
    machineId: string;
    expectedVersion: number;
    policy: HumanUsePolicy;
    operatorId: string;
    requestId: string;
  }) {
    const policy = HumanUsePolicySchema.parse(input.policy),
      time = this.now();
    if (!hasValidUnmanagedComputeConsent(policy, time))
      throw new ApplicationError("invalid_request");
    const snapshot = await loadMachineAdmission(this.db, input.machineId, time);
    if (snapshot.data.machine?.version !== input.expectedVersion)
      throw new ApplicationError("conflict");
    if (machinePolicyUpdateReasons(policyContext(snapshot, policy)).length)
      throw new ApplicationError("invalid_request");
    try {
      await this.db.batchTransaction([
        machineAdmissionFence(snapshot),
        {
          kind: "run",
          sql: "UPDATE machines SET management_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=?",
          params: [
            JSON.stringify({
              ...snapshot.data.machine.management,
              humanUsePolicy: policy,
            }),
            time,
            input.machineId,
            input.expectedVersion,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "UPDATE capacity_pools SET system_cpu_millis=?,system_memory_mib=?,system_scratch_mib=?,version=version+1,updated_at_ms=? WHERE machine_id=? AND parent_allocation_id IS NULL",
          params: [
            policy.systemReserve.cpuMillis,
            policy.systemReserve.memoryMiB,
            policy.systemReserve.scratchMiB,
            time,
            input.machineId,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'machine.human_use_policy_updated','machine',?,?,?,?)",
          params: [
            input.operatorId,
            input.machineId,
            input.requestId,
            time,
            JSON.stringify({ version: input.expectedVersion + 1, policy }),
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
      policy,
    };
  }
  async dueDockerObservations(now: number, minimumAgeMs = 45_000, limit = 16) {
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
  async dueTartObservations(now: number, minimumAgeMs = 45_000, limit = 16) {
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
    snapshot: Awaited<
      ReturnType<SQLiteMachineNodeStore["dueTartObservations"]>
    >[number],
    result: "healthy" | "degraded" | "unknown",
    observedAtMs?: number,
  ) {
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
    snapshot: Awaited<
      ReturnType<SQLiteMachineNodeStore["dueDockerObservations"]>
    >[number],
    result: "healthy" | "degraded" | "unknown",
    observedAtMs?: number,
    failure?: DockerFailure,
  ) {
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
  async createMachine(input: {
    powerOnly?: boolean | undefined;
    id?: string;
    name: string;
    hostOs: "linux" | "windows" | "macos";
    architecture: "amd64" | "arm64";
    capacity: { cpuMillis: number; memoryMiB: number; scratchMiB: number };
    operatorId: string;
  }) {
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
      ...(input.powerOnly
        ? []
        : [
            {
              kind: "run" as const,
              sql: "INSERT INTO holds(id,machine_id,kind,reason,created_by_consumer_id,created_at_ms) VALUES(?,?,'infrastructure','External always-on Docker base runtime dependency',?,?)",
              params: [randomUUID(), id, input.operatorId, time],
            },
          ]),
    ]);
    return {
      id,
      poolId,
      admission: "disabled",
      observedPower: "unknown",
      offline: false,
      powerEnabled: false,
      capacity: input.capacity,
    };
  }
  async renameMachine(machineId: string, name: string) {
    // The display alias is outside the operational version and observation timestamps.
    return this.db.get<{ machineId: string; name: string }>(
      "UPDATE machines SET name=? WHERE id=? RETURNING id AS machineId,name",
      [name, machineId],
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
          SELECT 1 FROM host_enrollments e WHERE e.machine_id=m.id AND e.host_identity=? AND e.snapshot_json IS NOT NULL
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
          SELECT 1 FROM host_enrollments e WHERE e.machine_id=m.id AND e.host_identity=? AND e.snapshot_json IS NOT NULL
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

  async configureRuntime(input: {
    nodeId: string;
    expectedVersion: number;
    config: Readonly<Record<string, unknown>>;
    operatorId: string;
    requestId: string;
  }) {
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
      admissionMode: "constant_online_manual_inventory",
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE nodes SET config_json=?,capabilities_json=CASE WHEN ? THEN json_remove(capabilities_json,'$.manualReport') ELSE capabilities_json END,observed_health=CASE WHEN ? THEN 'unknown' ELSE observed_health END,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled'",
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

  async configureTartRuntime(input: {
    nodeId: string;
    expectedVersion: number;
    config: Readonly<Record<string, unknown>>;
    operatorId: string;
    requestId: string;
  }) {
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
      admissionMode: "constant_online_manual_inventory",
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE nodes SET config_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled' AND backend_kind='tart' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=?)",
        params: [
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
            runtimeAgentId: (
              input.config.runtimeAgent as Record<string, unknown>
            ).id,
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

  async tartAttestationTarget(nodeId: string) {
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

  async attestCapabilities(input: {
    nodeId: string;
    expectedVersion: number;
    engineId: string;
    dockerVersion: string;
    architecture: "amd64" | "arm64";
    checkedAt: string;
    validForSeconds?: number;
    report: Readonly<{
      runId: string;
      sha256: string;
      storageScopes?: Readonly<Record<string, "passed">> | undefined;
      scopes: Readonly<
        Record<
          string,
          | Readonly<{ status: "passed"; summary: string; evidenceRef: string }>
          | undefined
        >
      >;
    }>;
    networkProfileRevisionIds: readonly string[];
    storageProfileRevisionIds?: readonly string[];
    operatorId: string;
    requestId: string;
  }) {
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
      "SELECT total_cpu_millis,total_memory_mib,total_scratch_mib FROM capacity_pools WHERE id=?",
      [node.pool_id],
    );
    if (!pool) throw new Error("Node capacity pool is unavailable");
    const previousCapabilities = parseJson(String(node.capabilities_json)) as
      | Record<string, unknown>
      | undefined;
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
        cpuMillis: integer(pool.total_cpu_millis),
        memoryMiB: integer(pool.total_memory_mib),
        scratchMiB: integer(pool.total_scratch_mib),
      },
      previousAdmissionMode: previousCapabilities?.admissionMode,
    });
    const checkedAt = qualification.checkedAtMs;
    const capabilityFingerprint = qualification.capabilityFingerprint;
    const capability = qualification.capability;
    const admissionMode = String(capability.admissionMode);
    const time = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE machines SET admission='enabled',desired_power='on',observed_power='on',power_lifecycle='idle',version=version+1,updated_at_ms=? WHERE id=? AND admission IN('disabled','enabled')",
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
            admissionMode,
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
      powerEnabled: false,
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
    input: Pick<
      TartQualificationRequest,
      "expectedNamespaceId" | "expectedTartVersion" | "templateDigest"
    > & {
      nodeId: string;
      operatorId: string;
      requestId: string;
    },
    target: TartQualificationTarget,
    decision: TartQualificationDecision,
  ) {
    const { capability, reportValidBeforeMs, checkedAtMs } = decision;
    const { capabilityFingerprint } = capability;
    const time = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE machines SET admission='enabled',desired_power='on',observed_power='on',power_lifecycle='idle',version=version+1,updated_at_ms=?
          WHERE id=? AND version=? AND admission IN('disabled','enabled')
            AND max(?,${sqliteCurrentTimeMs})<?
            AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.machine_id=machines.id AND o.kind='power.execution' AND o.state IN ('planned','running','unknown'))`,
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
      powerEnabled: false,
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

function projectMachine(
  snapshot: MachineAdmissionSnapshot,
  now: number,
  platform: MachineInventoryPlatform,
  rows: readonly AllocationInventoryRow[],
  deployment: EngineDeploymentReceipt | null,
) {
  const { context, data } = snapshot,
    machine = data.machine!;
  const nodes = context.nodes.map((n) => {
    const result = evaluateMachineAdmission(context, now, n.id);
    const pool = context.pools.find((p) => p.id === n.poolId);
    return {
      id: n.id,
      name: n.name,
      version: data.nodes.find((row) => row.id === n.id)!.version,
      admission: n.admission,
      observedHealth: isNodeObservationFresh(n.observedAtMs, now)
        ? n.observedHealth
        : "unknown",
      poolId: n.poolId,
      parentAllocationId: pool?.parentAllocationId ?? null,
      dependencies: [`machine:${machine.id}`, `pool:${n.poolId}`],
      admissionMode: n.manualInventory
        ? ("constant_online_manual_inventory" as const)
        : ("observed_host" as const),
      admissionAssurance: result.admissionAssurance,
      limitations: result.limitations,
      canAdmit: result.allowed,
      disabledReasons: result.reasons,
      available: result.available,
    };
  });
  const first = nodes.find((n) => n.canAdmit) ?? nodes[0];
  const result = evaluateMachineAdmission(context, now, first?.id);
  const root = context.pools.find((p) => p.parentAllocationId === null);
  const currentNodes = new Map(nodes.map((node) => [node.id, node]));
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
    observationFresh: result.hostObservation.state === "fresh",
    localHyperVOnline,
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
    ...data.nodes.map((node): DependencyEntry => {
      const runtime = HostEngine.fromBinding(node)?.describe();
      const view = currentNodes.get(node.id);
      const parentAllocationId = view?.parentAllocationId;
      const facts = {
        connectionVerified: runtime?.connection === "verified",
        health: view?.observedHealth ?? "unknown",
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
        name: node.name,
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
    hostObservation: result.hostObservation,
    capacity: root?.capacity ?? zeroResources(),
    systemReserve: root?.reserve ?? zeroResources(),
    humanUsePolicy: result.policy,
    policySource: context.policy
      ? ("configured" as const)
      : result.manual
        ? ("manual_inventory_frozen_budget" as const)
        : ("missing" as const),
    physicalUsage: result.physicalUsage,
    workloadUsage: result.workloadUsage,
    holds: context.holds.map(({ id, kind, reason }) => ({ id, kind, reason })),
    dependencyTree: tree,
    shutdownDisabledReasons: result.shutdownReasons,
    canAdmitTenants: nodes.some((n) => n.canAdmit),
    disabledReasons: nodes.some((n) => n.canAdmit) ? [] : result.reasons,
    nodes,
  };
}
