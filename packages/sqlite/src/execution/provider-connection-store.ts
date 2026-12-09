import type {
  DirectDockerEvidence,
  EngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import { SQLiteInstallationStore } from "../index.js";
import { randomUUID } from "node:crypto";
import type { Storage } from "../index.js";
import { StorageError } from "../index.js";
import type { TartRuntimeFacts } from "@hitchlet/contracts/internal";
import {
  hash,
  integer,
  nullableString,
  parseJson,
  projectEvidence,
  projectTartEvidence,
  projectHyperVEvidence,
  type Row,
} from "../admin-row-values.js";

export class SQLiteProviderConnectionStore {
  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
  ) {}
  async listConnections() {
    // The M0 seed is a synthetic execution binding, not Docker identity evidence.
    // Exclude only that exact marker; malformed real connections still fail the strict public schema.
    const rows = await this.db.all<Row>(
      "SELECT c.id,c.backend_kind,c.runtime_identity_id,c.current_revision_id,c.enabled,c.version,r.revision,r.endpoint_ref,r.provider_endpoint_id,r.verified_at_ms,r.evidence_json FROM provider_connections c LEFT JOIN provider_connection_revisions r ON r.id=c.current_revision_id WHERE NOT COALESCE(r.endpoint_ref='simulator://local' AND r.provider_endpoint_id='simulator' AND json_extract(r.evidence_json,'$.executionMode')='simulator',0) AND (c.backend_kind<>'docker' OR json_extract(r.config_json,'$.transport')='ssh') ORDER BY c.created_at_ms",
    );
    return rows.map((r) => ({
      id: String(r.id),
      backendKind: String(r.backend_kind),
      runtimeIdentityId: String(r.runtime_identity_id),
      currentRevisionId: nullableString(r.current_revision_id),
      enabled: Number(r.enabled) === 1,
      version: integer(r.version),
      revision: r.revision === null ? null : integer(r.revision),
      endpointUrl: nullableString(r.endpoint_ref),
      environmentId: nullableString(r.provider_endpoint_id),
      verifiedAtMs:
        r.verified_at_ms === null ? null : integer(r.verified_at_ms),
      evidence:
        r.evidence_json === null
          ? null
          : String(r.backend_kind) === "tart"
            ? projectTartEvidence(String(r.evidence_json))
            : String(r.backend_kind) === "hyperv"
              ? projectHyperVEvidence(String(r.evidence_json))
              : projectEvidence(String(r.evidence_json)),
    }));
  }
  discoveryOperation(operationId: string) {
    return this.db.get<Row>(
      "SELECT id,state,intent_json,result_json,created_at_ms,updated_at_ms FROM operations WHERE id=? AND kind='provider.discover' AND json_extract(intent_json,'$.type') IN ('tart.discovery','hyperv.discovery')",
      [operationId],
    );
  }
  async beginTartDiscovery(
    operationId: string,
    target: {
      runtimeIdentityId: string;
      runtimeProfile: Record<string, unknown>;
    },
    backend: "tart" | "hyperv" = "tart",
  ) {
    const installation = await new SQLiteInstallationStore(this.db).read();
    if (!installation) throw new Error("Installation is not initialized");
    const existing = await this.discoveryOperation(operationId);
    const saved = existing?.intent_json
      ? parseJson(String(existing.intent_json))
      : undefined;
    const connectionId =
        typeof saved?.connectionId === "string"
          ? saved.connectionId
          : randomUUID(),
      revisionId =
        typeof saved?.revisionId === "string" ? saved.revisionId : randomUUID(),
      intent = {
        type: `${backend}.discovery`,
        runtimeIdentityId: target.runtimeIdentityId,
        runtimeProfile: target.runtimeProfile,
        connectionId,
        revisionId,
      },
      time = this.now();
    await this.db.run(
      "INSERT INTO operations(id,installation_id,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,'provider.discover',?,?,'planned',?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
      [
        operationId,
        String(installation.installationId),
        Number(installation.controllerEpoch),
        operationId,
        `provider.discover:${operationId}`,
        hash(JSON.stringify(intent)),
        JSON.stringify(intent),
        time,
        time + 120_000,
        time,
        time,
      ],
    );
    const op = await this.discoveryOperation(operationId);
    if (!op || typeof op.intent_json !== "string")
      throw new RangeError("Tart discovery operation not found");
    const persisted = parseJson(String(op.intent_json));
    if (
      persisted.type !== `${backend}.discovery` ||
      persisted.runtimeIdentityId !== target.runtimeIdentityId ||
      JSON.stringify(persisted.runtimeProfile) !==
        JSON.stringify(target.runtimeProfile)
    )
      throw new RangeError("Tart discovery retry must use its stored target");
    if (op.state === "succeeded" && typeof op.result_json === "string")
      return {
        complete: parseJson(String(op.result_json)),
        installationId: String(installation.installationId),
        connectionId: String(persisted.connectionId),
        revisionId: String(persisted.revisionId),
      };
    await this.db.run(
      "UPDATE operations SET state='running',attempt_count=attempt_count+1,version=version+1,updated_at_ms=? WHERE id=? AND state IN ('planned','running','unknown')",
      [this.now(), operationId],
    );
    return {
      complete: null,
      installationId: String(installation.installationId),
      connectionId: String(persisted.connectionId),
      revisionId: String(persisted.revisionId),
    };
  }

  async completeTartDiscovery(
    operationId: string,
    target: {
      runtimeIdentityId: string;
      runtimeProfile: Record<string, unknown>;
    },
    connectionId: string,
    revisionId: string,
    facts:
      | TartRuntimeFacts
      | import("@hitchlet/contracts/internal").HyperVRuntimeFacts,
    backend: "tart" | "hyperv" = "tart",
  ) {
    const runtime = await this.db.get<Row>(
      "SELECT id FROM runtime_identities WHERE backend_kind=? AND native_kind=? AND native_id=?",
      [backend, backend + "_host", facts.nativeRuntimeNamespaceId],
    );
    const existing = await this.db.get<Row>(
      "SELECT id FROM provider_connections WHERE runtime_identity_id=?",
      [runtime?.id ?? ""],
    );
    if (existing) {
      const result = {
        duplicateRuntime: true,
        connectionId: String(existing.id),
        nativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId,
      };
      await this.db.run(
        "UPDATE operations SET state='succeeded',result_json=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'",
        [JSON.stringify(result), this.now(), operationId],
      );
      return { operationId, ...result };
    }
    const time = this.now(),
      profile = target.runtimeProfile,
      agent = profile.runtimeAgent as Record<string, unknown>,
      result = {
        duplicateRuntime: false,
        runtimeIdentityId: target.runtimeIdentityId,
        connectionId,
        connectionRevisionId: revisionId,
        nativeRuntimeNamespaceId: facts.nativeRuntimeNamespaceId,
        facts,
      };
    await this.db.batchTransaction([
      ...(!runtime
        ? [
            {
              kind: "run" as const,
              sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,?,?,?,?)",
              params: [
                target.runtimeIdentityId,
                backend,
                backend + "_host",
                facts.nativeRuntimeNamespaceId,
                time,
              ],
            },
          ]
        : []),
      {
        kind: "run",
        sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)",
        params: [connectionId, backend, target.runtimeIdentityId, time, time],
      },
      {
        kind: "run",
        sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,?,?,NULL,?,?,?,?,?)",
        params: [
          revisionId,
          connectionId,
          String(agent.baseUrl),
          String(agent.id),
          JSON.stringify(profile),
          target.runtimeIdentityId,
          time,
          JSON.stringify(facts),
          time,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND runtime_identity_id=? AND current_revision_id IS NULL",
        params: [revisionId, time, connectionId, target.runtimeIdentityId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='succeeded',result_json=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'",
        params: [JSON.stringify(result), time, operationId],
        expectChanges: 1,
      },
    ]);
    return { operationId, ...result };
  }
  /**
   * Records a verified SSH connection for a newly discovered Engine.
   * @param target - Enrollment from which the socket was reached.
   * @param secretRef - Existing enrollment credential reference.
   * @param evidence - Readback from the host's local daemon.
   * @remarks Direct and proxied Docker requests share one runtime identity and connection.
   */
  public async connectDockerOverSsh(
    target: EngineDeploymentTarget,
    secretRef: string,
    evidence: DirectDockerEvidence,
  ): Promise<void> {
    const runtimeId: string = randomUUID();
    const connectionId: string = randomUUID();
    const revisionId: string = randomUUID();
    const time: number = this.now();
    const host: string = target.attachment.host.includes(":")
      ? "[" + target.attachment.host + "]"
      : target.attachment.host;
    const endpoint: string = new URL(`ssh://${host}:${target.attachment.port}`)
      .href;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms)
          SELECT ?,'docker','docker_engine',?,? FROM host_enrollments e
          WHERE e.id=? AND e.machine_id=? AND e.host_identity=?
            AND json_extract(e.attachment_json,'$.host')=? AND json_extract(e.attachment_json,'$.port')=?
            AND json_extract(e.attachment_json,'$.hostKey')=?
          ON CONFLICT(backend_kind,native_kind,native_id) DO NOTHING`,
        params: [
          runtimeId,
          evidence.engineId,
          time,
          target.enrollmentId,
          target.machineId,
          target.attachment.identity,
          target.attachment.host,
          target.attachment.port,
          target.attachment.hostKey,
        ],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms)
          SELECT ?,'docker',r.id,?,? FROM runtime_identities r JOIN host_enrollments e
          WHERE r.backend_kind='docker' AND r.native_kind='docker_engine' AND r.native_id=?
            AND e.id=? AND e.machine_id=? AND e.host_identity=?
            AND json_extract(e.attachment_json,'$.host')=? AND json_extract(e.attachment_json,'$.port')=?
            AND json_extract(e.attachment_json,'$.hostKey')=?
            AND NOT EXISTS (SELECT 1 FROM provider_connections c WHERE c.runtime_identity_id=r.id)`,
        params: [
          connectionId,
          time,
          time,
          evidence.engineId,
          target.enrollmentId,
          target.machineId,
          target.attachment.identity,
          target.attachment.host,
          target.attachment.port,
          target.attachment.hostKey,
        ],
      },
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,
            config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,1,?,?,?,?,c.runtime_identity_id,?,?,? FROM provider_connections c WHERE c.id=?`,
        params: [
          revisionId,
          endpoint,
          target.enrollmentId,
          secretRef,
          JSON.stringify({ transport: "ssh", attachment: target.attachment }),
          time,
          JSON.stringify(evidence),
          time,
          connectionId,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?, version=version+1, updated_at_ms=? WHERE id=?",
        params: [revisionId, time, connectionId],
      },
    ]);
  }

  /**
   * Persists freshly verified SSH credentials for the same frozen Docker Engine.
   * @param previousRevisionId - Active immutable binding verified by the caller.
   * @param secretRef - Encrypted key reference supplied for this revision.
   * @param evidence - Docker probe through the replacement SSH credential.
   * @returns Activated references suitable for the offline recovery plan.
   */
  public async activateDockerSshRevision(
    previousRevisionId: string,
    secretRef: string,
    evidence: DirectDockerEvidence,
  ): Promise<{ connectionId: string; revisionId: string }> {
    const revisionId = randomUUID();
    const time = this.now();
    const current = await this.db.get<{ connectionId: string }>(
      "SELECT connection_id AS connectionId FROM provider_connection_revisions WHERE id=?",
      [previousRevisionId],
    );
    if (!current) throw new Error("Docker SSH revision no longer exists");
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,
          config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
          SELECT ?,c.id,(SELECT max(revision)+1 FROM provider_connection_revisions WHERE connection_id=c.id),
            r.endpoint_ref,r.provider_endpoint_id,?,r.config_json,c.runtime_identity_id,?,?,?
            FROM provider_connections c JOIN provider_connection_revisions r ON r.id=c.current_revision_id
            JOIN runtime_identities i ON i.id=c.runtime_identity_id
           WHERE r.id=? AND r.connection_id=c.id AND r.verified_runtime_identity_id=i.id
             AND json_extract(r.config_json,'$.transport')='ssh' AND i.native_id=? AND r.secret_version_ref<>?
             AND EXISTS(SELECT 1 FROM system_maintenance
                        WHERE singleton=1 AND json_extract(recovery_json,'$.stage')='controls_required')`,
        params: [
          revisionId,
          secretRef,
          time,
          JSON.stringify(evidence),
          time,
          previousRevisionId,
          evidence.engineId,
          secretRef,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE provider_connections SET current_revision_id=?,version=version+1,updated_at_ms=? WHERE id=? AND current_revision_id=?",
        params: [revisionId, time, current.connectionId, previousRevisionId],
        expectChanges: 1,
      },
    ]);
    return { connectionId: current.connectionId, revisionId };
  }

  async markUnknown(operationId: string, reasonCode: string) {
    await this.db.run(
      "UPDATE operations SET state='unknown',result_json=?,next_check_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'",
      [
        JSON.stringify({ code: reasonCode }),
        this.now() + 5000,
        this.now(),
        operationId,
      ],
    );
  }
}
