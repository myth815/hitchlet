import { mergeCheckoutProviderAttestation } from "./checkout-provider-attestation-merge.js";
import { qualifyMachineSql } from "./host-power.js";
import { deviceHyperV, hyperVSetupAdmission } from "./managed-hyperv.js";
import { fitsObservedHostBudget } from "@hitchlet/capacity";
import type { HyperVRuntimeFacts } from "@hitchlet/contracts/internal";
import type {
  HyperVAdministrationStore,
  HyperVAttestationTarget,
  HyperVCapabilityAttestationCommand,
  HyperVNodeRuntimeConfigCommand,
  HyperVObservationSnapshot,
  InventoryHyperVQualification,
  NodeCapabilityAttestationReceipt,
  NodeRuntimeConfigReceipt,
} from "@hitchlet/inventory";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { StorageError, type Storage } from "../index.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { integer, parseJson, type Row } from "../admin-row-values.js";
export class SQLiteHyperVAdminStore implements HyperVAdministrationStore {
  constructor(
    private readonly db: Storage,
    private readonly now: () => number,
    private readonly qualification: InventoryHyperVQualification,
  ) {}
  async dueObservations(
    now: number,
    minimumAgeMs = 45_000,
    limit = 16,
  ): Promise<readonly HyperVObservationSnapshot[]> {
    const rows = await this.db.all<Row>(
      `SELECT n.id AS node_id,n.version AS node_version,n.config_json,n.capabilities_json,n.observed_at_ms,
        n.provider_connection_id,n.runtime_identity_id,ri.native_id AS native_namespace_id,m.architecture,m.host_os,
        p.total_cpu_millis,p.total_memory_mib,c.version AS connection_version,c.current_revision_id,
        r.id AS revision_id,r.verified_runtime_identity_id,i.installation_id
       FROM nodes n
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='hyperv'
       JOIN machines m ON m.id=n.machine_id
       JOIN capacity_pools p ON p.id=n.pool_id
       JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.backend_kind='hyperv'
       JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
         AND r.verified_runtime_identity_id=n.runtime_identity_id
       JOIN installations i ON i.singleton=1
       WHERE n.backend_kind='hyperv' AND n.admission='enabled'
         AND n.capabilities_json<>'{}'
         AND json_extract(n.config_json,'$.executionMode')='hyperv'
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
  async recordObservation(
    snapshot: HyperVObservationSnapshot,
    result: "healthy" | "degraded" | "unknown",
    observedAtMs?: number,
    toolDiskCache?: HyperVRuntimeFacts["toolDiskCache"],
  ): Promise<boolean> {
    const time = this.now();
    const changes = await this.db.run(
      `UPDATE nodes SET capabilities_json=CASE WHEN ? IS NULL THEN capabilities_json ELSE json_set(capabilities_json,'$.toolDiskCache',json(?)) END,observed_health=?,observed_at_ms=CASE WHEN ?='healthy' THEN ? ELSE observed_at_ms END,updated_at_ms=?
       WHERE id=? AND version=? AND backend_kind='hyperv' AND admission='enabled'
         AND config_json=? AND capabilities_json=? AND observed_at_ms IS ?
         AND provider_connection_id=? AND runtime_identity_id=?
         AND EXISTS(SELECT 1 FROM machines m JOIN capacity_pools p ON p.id=nodes.pool_id
           WHERE m.id=nodes.machine_id AND m.architecture=? AND m.host_os=?
             AND p.total_cpu_millis=? AND p.total_memory_mib=?)
         AND EXISTS(
           SELECT 1 FROM runtime_identities ri JOIN provider_connections c
             ON c.runtime_identity_id=ri.id AND c.id=nodes.provider_connection_id
           JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
           WHERE ri.id=nodes.runtime_identity_id AND ri.backend_kind='hyperv'
             AND ri.native_id=? AND c.enabled=1 AND c.backend_kind='hyperv' AND c.version=?
             AND c.current_revision_id=? AND r.id=?
             AND r.verified_runtime_identity_id=nodes.runtime_identity_id
         )`,
      [
        toolDiskCache ? 1 : null,
        JSON.stringify(toolDiskCache ?? null),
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

  async configureRuntime(
    input: HyperVNodeRuntimeConfigCommand,
  ): Promise<NodeRuntimeConfigReceipt> {
    const node = await this.db.get<Row>(
      `SELECT n.admission,n.config_json,n.version,r.native_id FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='hyperv' AND ${hyperVSetupAdmission}`,
      [input.nodeId],
    );
    if (!node) throw new ApplicationError("not_found");
    if (Number(node.version) !== input.expectedVersion)
      throw new StorageError("STORAGE_CAS_FAILED", "Node version conflict");
    const time = this.now();
    const config = {
      ...parseJson(String(node.config_json)),
      executionMode: "hyperv",
      runtimeProfile: input.config,
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE nodes AS n SET capabilities_json=CASE WHEN json(config_json)<>json(?) THEN json_remove(capabilities_json,'$.checkoutProviderRegistration') ELSE capabilities_json END,config_json=?,version=version+1,updated_at_ms=?
          WHERE id=? AND version=? AND ${hyperVSetupAdmission} AND backend_kind='hyperv'
            AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=?)
            AND (?=1 OR (${deviceHyperV}))`,
        params: [
          JSON.stringify(config),
          JSON.stringify(config),
          time,
          input.nodeId,
          input.expectedVersion,
          String(node.native_id),
          input.config.runtimeAgent ? 1 : 0,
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
            backendKind: "hyperv",
            ...(input.config.runtimeAgent
              ? { runtimeAgentId: input.config.runtimeAgent.id }
              : { transport: "device" }),
            managementDenyRevisionId: input.config.managementDenyRevisionId,
          }),
        ],
      },
    ]);
    return {
      nodeId: input.nodeId,
      runtimeConfigured: true,
      admission: node.admission === "enabled" ? "enabled" : "disabled",
      version: input.expectedVersion + 1,
    };
  }

  async attestationTarget(
    nodeId: string,
  ): Promise<HyperVAttestationTarget | undefined> {
    const row = await this.db.get<Row>(
      `SELECT n.runtime_identity_id,n.config_json,n.version,pc.current_revision_id,ri.native_id,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id FROM nodes n JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='hyperv' WHERE n.id=? AND n.backend_kind='hyperv' AND ${hyperVSetupAdmission}`,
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
    input: HyperVCapabilityAttestationCommand,
  ): Promise<NodeCapabilityAttestationReceipt> {
    const node = await this.db.get<Row>(
      `SELECT n.machine_id,n.runtime_identity_id,n.pool_id,n.config_json,n.version,n.backend_kind,m.version AS machine_version,m.architecture,m.host_os,pc.current_revision_id,ri.native_id,r.evidence_json FROM nodes n JOIN machines m ON m.id=n.machine_id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=n.runtime_identity_id AND pc.enabled=1 JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='hyperv' JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=n.runtime_identity_id WHERE n.id=? AND n.backend_kind='hyperv' AND ${hyperVSetupAdmission}`,
      [input.nodeId],
    );
    if (
      !node ||
      Number(node.version) !== input.expectedVersion ||
      typeof node.current_revision_id !== "string" ||
      String(node.current_revision_id) !== input.expectedConnectionRevisionId
    )
      throw new Error(
        "Hyper-V Node version changed or Node is not ready for capability attestation",
      );
    const storedFacts = parseJson(String(node.evidence_json));
    const config = parseJson(String(node.config_json));
    const decision = this.qualification.qualify(
      input,
      {
        namespaceId: String(node.native_id),
        backend: String(node.backend_kind),
        hostOs: String(node.host_os),
        architecture: String(node.architecture),
        executionMode: config.executionMode,
        runtimeProfileConfigured: Boolean(config.runtimeProfile),
        verifiedNamespaceId: storedFacts.nativeRuntimeNamespaceId,
        verifiedHyperVVersion: storedFacts.hyperVVersion,
      },
      input.facts,
      this.now(),
    );
    const revisions = await this.db.all<Row>(
      `SELECT id FROM network_profile_revisions WHERE id IN (${input.networkProfileRevisionIds.map(() => "?").join(",")})`,
      [...input.networkProfileRevisionIds],
    );
    if (revisions.length !== input.networkProfileRevisionIds.length)
      throw new RangeError(
        "Hyper-V capability report references an unknown network revision",
      );
    if (node.pool_id === undefined || node.pool_id === null)
      throw new Error("Hyper-V Node capacity pool is unavailable");
    const pool = await this.db.get<Row>(
      "SELECT total_cpu_millis,total_memory_mib,total_scratch_mib,version FROM capacity_pools WHERE id=?",
      [node.pool_id],
    );
    if (!pool) throw new Error("Hyper-V Node capacity pool is unavailable");
    const capacity = {
      cpuMillis: integer(pool.total_cpu_millis),
      memoryMiB: integer(pool.total_memory_mib),
      scratchMiB: integer(pool.total_scratch_mib),
    };
    if (!fitsObservedHostBudget(capacity, decision.hardware))
      throw new RangeError(
        "Hyper-V capability capacity exceeds authenticated raw host capacity facts",
      );
    const qualified = this.qualification.attestedCapability(
      input,
      decision,
      String(node.current_revision_id),
      input.networkProfileRevisionIds,
      capacity,
    );
    const capability = await mergeCheckoutProviderAttestation(
      this.db,
      input.nodeId,
      input.expectedVersion,
      qualified,
    );
    const { capabilityFingerprint } = qualified;
    const time = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${qualifyMachineSql} AND version=?
            AND max(?,${sqliteCurrentTimeMs})<?`,
        params: [
          time,
          String(node.machine_id),
          integer(node.machine_version),
          time,
          decision.reportValidBeforeMs,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `UPDATE nodes AS n SET capabilities_json=?,admission='enabled',observed_health='healthy',observed_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND version=? AND ${hyperVSetupAdmission} AND backend_kind='hyperv' AND runtime_identity_id=(SELECT id FROM runtime_identities WHERE native_id=? AND backend_kind='hyperv') AND EXISTS(SELECT 1 FROM provider_connections pc WHERE pc.id=n.provider_connection_id AND pc.enabled=1 AND pc.runtime_identity_id=n.runtime_identity_id AND pc.current_revision_id=?) AND EXISTS(SELECT 1 FROM capacity_pools p WHERE p.id=n.pool_id AND p.id=? AND p.version=? AND p.total_cpu_millis=? AND p.total_memory_mib=? AND p.total_scratch_mib=?) AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||n.id)`,
        params: [
          JSON.stringify(capability),
          decision.checkedAtMs,
          time,
          input.nodeId,
          input.expectedVersion,
          input.expectedNamespaceId,
          input.expectedConnectionRevisionId,
          node.pool_id,
          integer(pool.version),
          integer(pool.total_cpu_millis),
          integer(pool.total_memory_mib),
          integer(pool.total_scratch_mib),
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
            backendKind: "hyperv",
            nativeNamespaceId: input.expectedNamespaceId,
            hyperVVersion: input.expectedHyperVVersion,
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
      version: input.expectedVersion + 1,
    };
  }
}
