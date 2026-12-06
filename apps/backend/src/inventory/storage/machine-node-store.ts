import { randomUUID } from "node:crypto";
import { StorageError, type Storage } from "../../persistence/index.js";
import { ApplicationError } from "../../common/application-error.js";
import {
  validAttestedCapability,
  passedCapabilityScopes,
  PORTAINER_FILTERED_SCOPES,
} from "../capabilities/attested-capability.js";
import { isNodeObservationFresh } from "../../capacity/index.js";
import {
  evaluateMachineAdmission,
  resourceKeys,
  zeroResources,
} from "../../capacity/index.js";
import {
  loadMachineAdmission,
  machineAdmissionFence,
  policyContext,
  type MachineAdmissionSnapshot,
} from "../../capacity/index.js";
import {
  HumanUsePolicySchema,
  type HumanUsePolicy,
} from "@hitchlet/contracts/admin";
import type {
  TartRuntimeFacts,
  PortainerFailure,
} from "@hitchlet/contracts/internal";
import {
  hash,
  canonicalJson,
  integer,
  parseJson,
  projectCapabilities,
  type Row,
} from "../../persistence/row-values.js";

export class SQLiteMachineNodeStore {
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
      "SELECT id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,observed_at_ms,version,(SELECT json_set(safe_details_json,'$.observedAtMs',occurred_at_ms) FROM audit_entries WHERE action='node.portainer_observation' AND target_id=nodes.id ORDER BY id DESC LIMIT 1) AS observation_failure FROM nodes ORDER BY created_at_ms",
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
      const promotionContext = {
        ...snapshot.context,
        nodes: snapshot.context.nodes.map((node) =>
          node.id === input.nodeId ? { ...node, manualInventory: false } : node,
        ),
      };
      const admission = evaluateMachineAdmission(
        promotionContext,
        time,
        input.nodeId,
      );
      const liveNode = snapshot.context.nodes.find(
        (node) => node.id === input.nodeId,
      );
      const capability = capabilities as Record<string, unknown>;
      const currentConnection = await this.db.get<Row>(
        "SELECT ri.native_id,pc.current_revision_id,m.architecture FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id JOIN machines m ON m.id=n.machine_id WHERE n.id=? AND pc.enabled=1 AND pc.current_revision_id IS NOT NULL",
        [input.nodeId],
      );
      const identityMatches =
        currentConnection !== undefined &&
        capability.engineId === String(currentConnection.native_id) &&
        capability.connectionRevisionId ===
          String(currentConnection.current_revision_id) &&
        capability.architecture === String(currentConnection.architecture) &&
        Array.isArray(capability.architectures) &&
        capability.architectures.includes(
          String(currentConnection.architecture),
        );
      if (
        row.admission !== "enabled" ||
        row.observed_health !== "healthy" ||
        !isNodeObservationFresh(
          row.observed_at_ms === null ? null : integer(row.observed_at_ms),
          time,
        ) ||
        String(row.backend_kind) !== "portainer" ||
        !liveNode ||
        !validAttestedCapability(capability) ||
        !identityMatches ||
        !admission.allowed ||
        !(
          admission.admissionAssurance === "complete_host" ||
          admission.admissionAssurance === "bounded_partial_host"
        )
      )
        throw new ApplicationError("conflict");
      statements.push(machineAdmissionFence(snapshot));
      statements.push({
        kind: "run" as const,
        sql: "UPDATE nodes SET version=version WHERE id=? AND EXISTS(SELECT 1 FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=pc.runtime_identity_id JOIN provider_connection_revisions pcr ON pcr.id=pc.current_revision_id AND pcr.verified_runtime_identity_id=ri.id JOIN machines m ON m.id=n.machine_id WHERE n.id=? AND pc.enabled=1 AND pc.current_revision_id=? AND ri.native_id=? AND m.architecture=?)",
        params: [
          input.nodeId,
          input.nodeId,
          String(currentConnection!.current_revision_id),
          String(currentConnection!.native_id),
          String(currentConnection!.architecture),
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
    const rows = await this.db.all<Row>(
      "SELECT id FROM machines ORDER BY created_at_ms,id",
    );
    const now = this.now();
    return Promise.all(
      rows.map(async (row) =>
        projectMachine(
          await loadMachineAdmission(this.db, String(row.id), now),
          now,
        ),
      ),
    );
  }
  async machineDryRun(machineId: string) {
    const now = this.now();
    return projectMachine(
      await loadMachineAdmission(this.db, machineId, now),
      now,
    );
  }
  async machinePolicyDryRun(input: {
    machineId: string;
    expectedVersion: number;
    policy: HumanUsePolicy;
  }) {
    const policy = HumanUsePolicySchema.parse(input.policy),
      now = this.now();
    validateComputeConsent(policy, now);
    const snapshot = await loadMachineAdmission(this.db, input.machineId, now);
    if (snapshot.data.machine?.version !== input.expectedVersion)
      throw new ApplicationError("conflict");
    const proposed = { ...snapshot, context: policyContext(snapshot, policy) };
    const updateDisabledReasons = policyUpdateReasons(proposed);
    return {
      machine: projectMachine(proposed, now),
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
    validateComputeConsent(policy, time);
    const snapshot = await loadMachineAdmission(this.db, input.machineId, time);
    if (snapshot.data.machine?.version !== input.expectedVersion)
      throw new ApplicationError("conflict");
    if (
      policyUpdateReasons({
        ...snapshot,
        context: policyContext(snapshot, policy),
      }).length
    )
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
  async duePortainerObservations(
    now: number,
    minimumAgeMs = 45_000,
    limit = 16,
  ) {
    const rows = await this.db.all<Row>(
      `SELECT n.id AS node_id,n.version AS node_version,n.admission,n.config_json,n.capabilities_json,n.observed_at_ms,
        n.provider_connection_id,n.runtime_identity_id,ri.native_id AS engine_id,m.architecture,
        p.total_cpu_millis,p.total_memory_mib,p.total_scratch_mib,c.version AS connection_version,c.current_revision_id,
        r.id AS revision_id,r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,r.verified_runtime_identity_id
       FROM nodes n
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='portainer'
       JOIN machines m ON m.id=n.machine_id
       JOIN capacity_pools p ON p.id=n.pool_id
       JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1
       JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
         AND r.verified_runtime_identity_id=n.runtime_identity_id
       WHERE n.backend_kind='portainer' AND n.admission='enabled'
         AND json_extract(n.config_json,'$.executionMode')='portainer'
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
    return rows.map((row) => ({
      nodeId: String(row.node_id),
      nodeVersion: integer(row.node_version),
      configJson: String(row.config_json),
      capabilitiesJson: String(row.capabilities_json),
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
    }));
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
  async recordPortainerObservation(
    snapshot: Awaited<
      ReturnType<SQLiteMachineNodeStore["duePortainerObservations"]>
    >[number],
    result: "healthy" | "degraded" | "unknown",
    observedAtMs?: number,
    failure?: PortainerFailure,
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
        "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) SELECT 'controller','controller','node.portainer_observation','node',?,?,?,? WHERE COALESCE((SELECT safe_details_json FROM audit_entries WHERE action='node.portainer_observation' AND target_id=? ORDER BY id DESC LIMIT 1),'null')<>?",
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
  async registerNode(input: {
    name: string;
    machineId: string;
    connectionId: string;
    operatorId: string;
  }) {
    const connection = await this.db.get<Row>(
      "SELECT c.backend_kind,c.runtime_identity_id,c.current_revision_id,r.provider_endpoint_id,r.evidence_json,ri.native_id FROM provider_connections c JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.verified_runtime_identity_id=c.runtime_identity_id JOIN runtime_identities ri ON ri.id=c.runtime_identity_id AND ri.backend_kind=c.backend_kind WHERE c.id=? AND c.enabled=1",
      [input.connectionId],
    );
    const machine = await this.db.get<Row>(
      "SELECT id,architecture,host_os FROM machines WHERE id=? AND admission='disabled'",
      [input.machineId],
    );
    const pool = await this.db.get<Row>(
      "SELECT id,total_cpu_millis,total_memory_mib,total_scratch_mib FROM capacity_pools WHERE machine_id=? AND parent_allocation_id IS NULL",
      [input.machineId],
    );
    if (!connection || !machine || !pool)
      throw new RangeError(
        "Node requires an existing disabled manual machine and verified connection revision",
      );
    const id = randomUUID(),
      time = this.now();
    const evidence = parseJson(String(connection.evidence_json));
    if (String(connection.backend_kind) === "tart") {
      if (
        machine.host_os !== "macos" ||
        machine.architecture !== "arm64" ||
        evidence.nativeRuntimeNamespaceId !== connection.native_id ||
        evidence.hostOS !== "macos" ||
        evidence.hostArch !== "arm64" ||
        typeof evidence.hostCpuCount !== "number" ||
        !Number.isSafeInteger(evidence.hostCpuCount) ||
        evidence.hostCpuCount < 1 ||
        typeof evidence.hostMemoryBytes !== "number" ||
        !Number.isSafeInteger(evidence.hostMemoryBytes) ||
        evidence.hostMemoryBytes < 1 ||
        Number(pool.total_cpu_millis) > evidence.hostCpuCount * 1000 ||
        Number(pool.total_memory_mib) >
          Math.floor(evidence.hostMemoryBytes / 1024 ** 2)
      )
        throw new RangeError(
          "Tart machine budget must fit authenticated macOS arm64 host capacity facts; node remains unqualified until manual attestation",
        );
    } else if (String(connection.backend_kind) === "hyperv") {
      if (
        machine.host_os !== "windows" ||
        machine.architecture !== "amd64" ||
        evidence.nativeRuntimeNamespaceId !== connection.native_id ||
        evidence.available !== true ||
        evidence.hostOS !== "windows" ||
        evidence.hostArchitecture !== "AMD64" ||
        typeof evidence.hostCpuCount !== "number" ||
        !Number.isSafeInteger(evidence.hostCpuCount) ||
        evidence.hostCpuCount < 1 ||
        typeof evidence.hostMemoryBytes !== "number" ||
        !Number.isSafeInteger(evidence.hostMemoryBytes) ||
        evidence.hostMemoryBytes < 1 ||
        Number(pool.total_cpu_millis) > evidence.hostCpuCount * 1000 ||
        Number(pool.total_memory_mib) >
          Math.floor(evidence.hostMemoryBytes / 1024 ** 2)
      )
        throw RangeError(
          "Hyper-V machine budget must fit authenticated Windows amd64 host facts",
        );
    } else if (
      evidence.architecture !== machine.architecture ||
      evidence.os !== "linux" ||
      Number(pool.total_cpu_millis) > Number(evidence.cpuCount) * 1000 ||
      Number(pool.total_memory_mib) >
        Math.floor(Number(evidence.memoryBytes) / 1024 ** 2)
    )
      throw new RangeError(
        "Machine budget or Engine platform exceeds verified Linux runtime hardware evidence",
      );
    const operator = await this.db.get<Row>(
      "SELECT authorization_json,version FROM consumers WHERE id=? AND status='active'",
      [input.operatorId],
    );
    if (!operator)
      throw new RangeError("Active node registering operator not found");
    const authorization = parseJson(String(operator.authorization_json));
    const existingNodeIds = authorization.nodeIds;
    if (
      existingNodeIds !== "all" &&
      (!Array.isArray(existingNodeIds) ||
        existingNodeIds.some((value) => typeof value !== "string"))
    )
      throw new TypeError("Operator node authorization is invalid");
    const statements: import("../../persistence/protocol.js").Statement[] = [
      {
        kind: "run",
        sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,config_json,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,'disabled','unknown','{}',?,?,?)",
        params: [
          id,
          input.machineId,
          input.name,
          String(connection.backend_kind),
          input.connectionId,
          String(connection.runtime_identity_id),
          String(pool.id),
          JSON.stringify({
            providerEndpointId: connection.provider_endpoint_id,
            ...(["tart", "hyperv"].includes(String(connection.backend_kind))
              ? { executionMode: String(connection.backend_kind) }
              : {}),
          }),
          time,
          time,
        ],
      },
    ];
    if (
      typeof evidence.unmanagedContainerCount === "number" &&
      evidence.unmanagedContainerCount > 0
    )
      statements.push({
        kind: "run",
        sql: "INSERT INTO holds(id,machine_id,kind,reason,created_by_consumer_id,created_at_ms) VALUES(?,?,'unmanaged_work',?,?,?)",
        params: [
          randomUUID(),
          input.machineId,
          `${evidence.unmanagedContainerCount} unowned Docker containers observed; manual inventory required`,
          input.operatorId,
          time,
        ],
      });
    if (existingNodeIds !== "all")
      statements.push({
        kind: "run",
        sql: "UPDATE consumers SET authorization_json=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND status='active'",
        params: [
          JSON.stringify({
            ...authorization,
            nodeIds: [...new Set([...existingNodeIds, id])],
          }),
          time,
          input.operatorId,
          Number(operator.version),
        ],
        expectChanges: 1,
      });
    await this.db.batchTransaction(statements);
    return {
      id,
      machineId: input.machineId,
      connectionId: input.connectionId,
      admission: "disabled",
      observedHealth: "unknown",
      capabilities: { verified: false },
      offline: false,
    };
  }

  async configureRuntime(input: {
    nodeId: string;
    expectedVersion: number;
    config: Readonly<Record<string, unknown>>;
    operatorId: string;
    requestId: string;
  }) {
    const node = await this.db.get<Row>(
      "SELECT n.machine_id,n.runtime_identity_id,n.backend_kind,n.config_json,n.version,r.native_id FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='portainer' AND n.admission='disabled'",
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
      executionMode: "portainer",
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

  tartAttestationTarget(nodeId: string) {
    return this.db.get<Row>(
      "SELECT n.runtime_identity_id,n.config_json,n.version,pc.current_revision_id,ri.native_id,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='tart' WHERE n.id=? AND n.backend_kind='tart' AND n.admission='disabled'",
      [nodeId],
    );
  }

  async attestCapabilities(input: {
    nodeId: string;
    expectedVersion: number;
    engineId: string;
    dockerVersion: string;
    portainerVersion: string;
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
      "SELECT n.machine_id,n.runtime_identity_id,n.pool_id,n.config_json,n.capabilities_json,n.version,m.architecture,m.admission AS machine_admission,pc.current_revision_id,ri.native_id,r.evidence_json FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='portainer' AND n.admission='disabled'",
      [input.nodeId],
    );
    const checkedAt = Date.parse(input.checkedAt),
      now = this.now(),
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
    if (
      String(node.native_id) !== input.engineId ||
      providerEvidence.dockerVersion !== input.dockerVersion ||
      providerEvidence.portainerVersion !== input.portainerVersion ||
      String(node.architecture) !== input.architecture ||
      input.checkedAt === "" ||
      !Number.isFinite(checkedAt) ||
      checkedAt > now + 30_000 ||
      checkedAt < now - 30 * 60_000 ||
      !Number.isSafeInteger(validForSeconds) ||
      validForSeconds < 3600 ||
      validForSeconds > 30 * 24 * 3600 ||
      !passedCapabilityScopes(input.report.scopes, ["resourceLimits"])
    )
      throw new RangeError(
        "Manual test report must match the current Engine and include passed resource-limit evidence",
      );
    const revisions = await this.db.all<Row>(
      `SELECT id,policy_json FROM network_profile_revisions WHERE id IN (${input.networkProfileRevisionIds.map(() => "?").join(",")})`,
      [...input.networkProfileRevisionIds],
    );
    if (revisions.length !== input.networkProfileRevisionIds.length)
      throw new RangeError(
        "Capability report references an unknown network revision",
      );
    const filteredRevisions = revisions.filter(
      (revision) =>
        parseJson(String(revision.policy_json)).dockerMode !== "bridge",
    );
    const filteredVerified = passedCapabilityScopes(
      input.report.scopes,
      PORTAINER_FILTERED_SCOPES,
    );
    if (filteredRevisions.length && !filteredVerified)
      throw new RangeError(
        "Filtered Docker revisions require all six passed test scopes",
      );
    const storageRevisions = input.storageProfileRevisionIds ?? [];
    if (storageRevisions.length) {
      if (
        !input.report.storageScopes ||
        Object.keys(input.report.storageScopes).length !== 4
      )
        throw new RangeError("Storage attestation requires four passed scopes");
      const found = await this.db.all<Row>(
        `SELECT id FROM storage_profile_revisions WHERE id IN (${storageRevisions.map(() => "?").join(",")})`,
        storageRevisions,
      );
      if (found.length !== storageRevisions.length)
        throw new RangeError("Unknown storage revision");
    }
    const config = parseJson(String(node.config_json)) as Record<
      string,
      unknown
    >;
    if (config.executionMode !== "portainer" || !config.runtimeProfile)
      throw new RangeError(
        "Runtime Agent and network baseline must be configured before capability attestation",
      );
    if (node.pool_id === undefined || node.pool_id === null)
      throw new Error("Node capacity pool is unavailable");
    const pool = await this.db.get<Row>(
      "SELECT total_cpu_millis,total_memory_mib,total_scratch_mib FROM capacity_pools WHERE id=?",
      [node.pool_id],
    );
    if (!pool) throw new Error("Node capacity pool is unavailable");
    const capabilityFingerprint = hash(
      JSON.stringify({
        engineId: input.engineId,
        connectionRevisionId: String(node.current_revision_id),
        dockerVersion: input.dockerVersion,
        portainerVersion: input.portainerVersion,
        architecture: input.architecture,
        checkedAt: input.checkedAt,
        networkProfileRevisionIds: input.networkProfileRevisionIds,
        storageProfileRevisionIds: storageRevisions,
        report: input.report,
      }),
    );
    const previousCapabilities = parseJson(String(node.capabilities_json)) as
      | Record<string, unknown>
      | undefined;
    const admissionMode =
      previousCapabilities?.admissionMode === "observed_host"
        ? "observed_host"
        : "constant_online_manual_inventory";
    const capability = {
      cpuHardLimit: "verified",
      memoryHardLimit: "verified",
      scratchHardLimit: "unsupported",
      networkPolicyEnforcement: filteredVerified ? "verified" : "unsupported",
      storagePolicyEnforcement: storageRevisions.length
        ? "verified"
        : "unsupported",
      supportedAccess: passedCapabilityScopes(input.report.scopes, [
        "sshBootstrap",
      ])
        ? ["ssh"]
        : [],
      resourceKinds: ["container"],
      architectures: [input.architecture],
      guestOs: ["linux"],
      capacity: {
        cpuMillis: integer(pool.total_cpu_millis),
        memoryMiB: integer(pool.total_memory_mib),
        scratchMiB: integer(pool.total_scratch_mib),
      },
      verifiedNetworkProfileRevisionIds: filteredVerified
        ? filteredRevisions.map((revision) => String(revision.id))
        : [],
      verifiedStorageProfileRevisionIds: [...storageRevisions],
      providerVersion: `Portainer/${input.portainerVersion}; Docker/${input.dockerVersion}`,
      expiresAt: new Date(checkedAt + validForSeconds * 1000).toISOString(),
      observedAt: new Date(checkedAt).toISOString(),
      evidenceValidForSeconds: validForSeconds,
      capabilityFingerprint,
      admissionMode,
      connectionRevisionId: String(node.current_revision_id),
      engineId: input.engineId,
      dockerVersion: input.dockerVersion,
      portainerVersion: input.portainerVersion,
      architecture: input.architecture,
      offline: false,
      powerEnabled: false,
      manualReport: input.report,
    };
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
        sql: "UPDATE nodes SET admission='enabled',observed_health='healthy',capabilities_json=?,observed_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=?)",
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

  async attestTartCapabilities(input: {
    nodeId: string;
    networkMode?: "trusted_nat" | "isolated" | undefined;
    expectedVersion: number;
    expectedConnectionRevisionId: string;
    expectedNamespaceId: string;
    expectedTartVersion: string;
    templateRef: string;
    templateDigest: string;
    guestOs: "linux" | "macos";
    architecture: "arm64";
    checkedAt: string;
    validForSeconds?: number | undefined;
    report: Readonly<{
      runId: string;
      sha256: string;
      scopes: Readonly<
        Record<
          string,
          | Readonly<{ status: "passed"; summary: string; evidenceRef: string }>
          | undefined
        >
      >;
    }>;
    networkProfileRevisionIds: readonly string[];
    operatorId: string;
    requestId: string;
    facts: TartRuntimeFacts;
  }) {
    const networkMode = input.networkMode ?? "trusted_nat";
    const requiredScopes =
      networkMode === "trusted_nat"
        ? ["resourceLimits", "sshBootstrap", "cleanupRecovery"]
        : [
            "resourceLimits",
            "firewallInput",
            "firewallForward",
            "ipv6",
            "sshBootstrap",
            "cleanupRecovery",
          ];
    const node = await this.db.get<Row>(
      "SELECT n.machine_id,n.runtime_identity_id,n.pool_id,n.config_json,n.version,n.backend_kind,m.architecture,m.host_os,pc.current_revision_id,ri.native_id,r.evidence_json FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id AND pc.enabled=1 JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='tart' JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='tart' AND n.admission='disabled'",
      [input.nodeId],
    );
    const checkedAt = Date.parse(input.checkedAt),
      now = this.now(),
      validForSeconds = input.validForSeconds ?? 3600,
      proof = input.facts.templates.find(
        (item) => item.templateRef.name === input.templateRef,
      );
    if (
      !node ||
      Number(node.version) !== input.expectedVersion ||
      typeof node.current_revision_id !== "string" ||
      String(node.current_revision_id) !== input.expectedConnectionRevisionId
    )
      throw new Error(
        "Tart Node version changed or Node is not ready for capability attestation",
      );
    const storedFacts = parseJson(String(node.evidence_json));
    const config = parseJson(String(node.config_json));
    if (
      String(node.native_id) !== input.expectedNamespaceId ||
      String(node.backend_kind) !== "tart" ||
      String(node.architecture) !== "arm64" ||
      String(node.host_os) !== "macos" ||
      config.executionMode !== "tart" ||
      !config.runtimeProfile ||
      input.architecture !== "arm64" ||
      input.facts.nativeRuntimeNamespaceId !== input.expectedNamespaceId ||
      input.facts.hostOS !== "macos" ||
      input.facts.hostArch !== "arm64" ||
      input.facts.tartVersion !== input.expectedTartVersion ||
      storedFacts.nativeRuntimeNamespaceId !== input.expectedNamespaceId ||
      storedFacts.tartVersion !== input.expectedTartVersion ||
      !proof ||
      proof.proofKind !== "sealed_local_bundle_v1" ||
      proof.artifactDigest !== input.templateDigest ||
      proof.templateRef.source !== "local" ||
      proof.templateRef.guestArch !== "arm64" ||
      proof.templateRef.guestOS !==
        (input.guestOs === "macos" ? "darwin" : "linux") ||
      input.checkedAt === "" ||
      !Number.isFinite(checkedAt) ||
      checkedAt > now + 30_000 ||
      checkedAt < now - 30 * 60_000 ||
      !Number.isSafeInteger(validForSeconds) ||
      validForSeconds < 3600 ||
      validForSeconds > 30 * 24 * 3600 ||
      requiredScopes.some(
        (name) => input.report.scopes[name]?.status !== "passed",
      )
    )
      throw new RangeError(
        "Tart attestation must match the current namespace, sealed template and the required qualification scopes",
      );
    const revisions = await this.db.all<Row>(
      `SELECT id FROM network_profile_revisions WHERE id IN (${input.networkProfileRevisionIds.map(() => "?").join(",")})`,
      [...input.networkProfileRevisionIds],
    );
    if (revisions.length !== input.networkProfileRevisionIds.length)
      throw new RangeError(
        "Tart capability report references an unknown network revision",
      );
    if (node.pool_id === undefined || node.pool_id === null)
      throw new Error("Tart Node capacity pool is unavailable");
    const pool = await this.db.get<Row>(
      "SELECT total_cpu_millis,total_memory_mib,total_scratch_mib FROM capacity_pools WHERE id=?",
      [node.pool_id],
    );
    if (!pool) throw new Error("Tart Node capacity pool is unavailable");
    if (
      input.facts.hostCpuCount < 1 ||
      Number(pool.total_cpu_millis) > input.facts.hostCpuCount * 1000 ||
      Number(pool.total_memory_mib) >
        Math.floor(input.facts.hostMemoryBytes / 1024 ** 2)
    )
      throw new RangeError(
        "Tart capability capacity exceeds authenticated raw host capacity facts",
      );
    const capabilityFingerprint = hash(
      JSON.stringify({
        backendKind: "tart",
        namespaceId: input.expectedNamespaceId,
        connectionRevisionId: String(node.current_revision_id),
        tartVersion: input.expectedTartVersion,
        templateRef: input.templateRef,
        templateDigest: input.templateDigest,
        guestOs: input.guestOs,
        checkedAt: input.checkedAt,
        networkMode,
        networkProfileRevisionIds: input.networkProfileRevisionIds,
        report: input.report,
      }),
    );
    const capability = {
      cpuHardLimit: "verified",
      memoryHardLimit: "verified",
      scratchHardLimit: "unsupported",
      networkMode,
      networkPolicyEnforcement:
        networkMode === "trusted_nat" ? "unsupported" : "verified",
      storagePolicyEnforcement: "unsupported",
      supportedAccess: ["ssh"],
      resourceKinds: ["vm"],
      architectures: ["arm64"],
      guestOs: [input.guestOs],
      capacity: {
        cpuMillis: integer(pool.total_cpu_millis),
        memoryMiB: integer(pool.total_memory_mib),
        scratchMiB: integer(pool.total_scratch_mib),
      },
      verifiedNetworkProfileRevisionIds: [...input.networkProfileRevisionIds],
      verifiedStorageProfileRevisionIds: [],
      providerVersion: `Tart/${input.expectedTartVersion}`,
      expiresAt: new Date(checkedAt + validForSeconds * 1000).toISOString(),
      observedAt: new Date(checkedAt).toISOString(),
      evidenceValidForSeconds: validForSeconds,
      capabilityFingerprint,
      admissionMode: "constant_online_manual_inventory",
      connectionRevisionId: String(node.current_revision_id),
      nativeNamespaceId: input.expectedNamespaceId,
      tartVersion: input.expectedTartVersion,
      templateRef: input.templateRef,
      templateDigest: input.templateDigest,
      architecture: "arm64",
      offline: false,
      powerEnabled: false,
      manualReport: input.report,
    };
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
        sql: "UPDATE nodes SET capabilities_json=?,admission='enabled',observed_health='healthy',observed_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND admission='disabled' AND backend_kind='tart' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=? AND backend_kind='tart')",
        params: [
          JSON.stringify(capability),
          checkedAt,
          time,
          input.nodeId,
          input.expectedVersion,
          input.expectedNamespaceId,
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
      version: input.expectedVersion + 1,
    };
  }
}

/** Policy ceilings can be reduced below existing use: those claims remain charged and new
 * admission stops. A new physical reserve may not confiscate already occupied capacity. */
function validateComputeConsent(policy: HumanUsePolicy, now: number) {
  const until = policy.unmanagedComputeConsentUntilMs;
  if (until !== undefined && (until <= now || until > now + 3_600_000))
    throw new ApplicationError("invalid_request");
}

function policyUpdateReasons(snapshot: MachineAdmissionSnapshot): string[] {
  const roots = snapshot.context.pools.filter(
    (p) => p.parentAllocationId === null,
  );
  const root = roots[0],
    policy = snapshot.context.policy;
  if (!root || roots.length !== 1 || !policy)
    return ["One physical root pool and valid policy are required"];
  const used = snapshot.context.claims
    .filter((c) => c.poolId === root.id && c.state !== "released")
    .reduce(
      (sum, c) => ({
        cpuMillis: sum.cpuMillis + c.resources.cpuMillis,
        memoryMiB: sum.memoryMiB + c.resources.memoryMiB,
        scratchMiB: sum.scratchMiB + c.resources.scratchMiB,
      }),
      zeroResources(),
    );
  return resourceKeys.flatMap((k) =>
    policy.systemReserve[k] + policy.unattendedMaximum[k] > root.capacity[k] ||
    policy.systemReserve[k] + policy.attendedMaximum[k] > root.capacity[k]
      ? [`Policy ${k} ceiling plus reserve exceeds root capacity`]
      : used[k] + policy.systemReserve[k] > root.capacity[k]
        ? [`Reserve ${k} conflicts with unreleased physical claims`]
        : [],
  );
}
function projectMachine(snapshot: MachineAdmissionSnapshot, now: number) {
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
  const tree: {
    key: string;
    parentKey: string | null;
    kind: "machine" | "pool" | "node" | "allocation";
    id: string;
    name: string;
    purpose: string | null;
    claimed: ReturnType<typeof zeroResources>;
  }[] = [
    {
      key: `machine:${machine.id}`,
      parentKey: null,
      kind: "machine",
      id: machine.id,
      name: machine.name,
      purpose: null,
      claimed: result.physicalUsage,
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
    ...context.nodes.map((n) => ({
      key: `node:${n.id}`,
      parentKey: `pool:${n.poolId}`,
      kind: "node" as const,
      id: n.id,
      name: n.name,
      purpose: null,
      claimed: zeroResources(),
    })),
    ...context.allocations.map((a) => ({
      key: `allocation:${a.id}`,
      parentKey: `node:${a.nodeId}`,
      kind: "allocation" as const,
      id: a.id,
      name: `${a.purpose} · ${a.observedState} / ${a.cleanupStatus}`,
      purpose: a.purpose,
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
    })),
  ];
  return {
    machineId: machine.id,
    name: machine.name,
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
