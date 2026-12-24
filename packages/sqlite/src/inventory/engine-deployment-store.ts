import {
  EngineDeploymentReceiptSchema,
  engineDeploymentHostIdentity,
  type EngineDeploymentReceipt,
  type EngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
  EngineConnectionOwner,
  EngineDeploymentStore,
  InterruptedEngineDeployment,
} from "@hitchlet/inventory";
import { createHash } from "node:crypto";
import type { Storage } from "../index.js";
import { SQLiteRuntimeBindings } from "../execution/runtime-bindings.js";

/** Stores native engine actions in the existing durable operation ledger. */
export class SQLiteEngineDeploymentStore implements EngineDeploymentStore {
  private readonly bindings: SQLiteRuntimeBindings;

  public constructor(private readonly db: Storage) {
    this.bindings = new SQLiteRuntimeBindings(db);
  }

  public async target(
    machineId: string,
  ): Promise<EngineDeploymentTarget | undefined> {
    const row = await this.db.get<{
      id: string;
      host_os: string;
      architecture: "amd64" | "arm64";
      os_version: string | null;
      device_identity: string;
    }>(
      `SELECT e.id,m.host_os,m.architecture,json_extract(e.snapshot_json,'$.version') AS os_version,
        e.host_identity AS device_identity
       FROM host_enrollments e JOIN machines m ON m.id=e.machine_id
       WHERE m.id=? AND m.source='local' AND e.host_identity IS NOT NULL
         AND e.device_credential_hash IS NOT NULL AND e.snapshot_json IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.enrollment_id=e.id)`,
      [machineId],
    );
    if (!row) return undefined;
    return {
      machineId,
      enrollmentId: row.id,
      os: row.host_os,
      architecture: row.architecture,
      osVersion: row.os_version ?? "",
      deviceIdentity: row.device_identity,
    };
  }

  public async status(
    machineId: string,
  ): Promise<EngineDeploymentReceipt | null> {
    const row = await this.db.get<{
      result_json: string;
      native_id: string | null;
    }>(
      `SELECT o.result_json,i.native_id FROM operations o
       LEFT JOIN nodes n ON n.id=json_extract(o.result_json,'$.nodeId') AND n.machine_id=o.machine_id
       LEFT JOIN runtime_identities i ON i.id=n.runtime_identity_id
       WHERE o.dedup_key=?`,
      ["docker-engine:" + machineId],
    );
    if (!row) return null;
    const receipt = EngineDeploymentReceiptSchema.parse(
      JSON.parse(row.result_json),
    );
    if (receipt.phase !== "registered") return receipt;
    const connection =
      row.native_id === null ? undefined : await this.connection(row.native_id);
    return connection &&
      connection.nodeId === receipt.nodeId &&
      connection.machineId === machineId
      ? {
          ...receipt,
          ...(connection.ownership ? { ownership: connection.ownership } : {}),
        }
      : { ...receipt, phase: "awaiting_connection", nodeId: null, issue: null };
  }

  public async recoverable(
    now: number,
  ): Promise<readonly InterruptedEngineDeployment[]> {
    return this.db.all<InterruptedEngineDeployment>(
      `SELECT o.id AS operationId,o.machine_id AS machineId,json_extract(o.intent_json,'$.operatorId') AS operatorId
       FROM operations o JOIN installations i ON i.singleton=1
       WHERE o.kind='host_engine_deploy' AND o.state='running'
         AND json_type(o.intent_json,'$.operatorId')='text'
         AND NOT EXISTS(SELECT 1 FROM system_maintenance WHERE singleton=1 AND recovery_json IS NOT NULL)
         AND (o.controller_epoch<i.controller_epoch OR o.locked_until_ms<=?
           OR (o.owner_token IS NULL AND o.next_check_at_ms<=?))
       ORDER BY o.created_at_ms,o.id`,
      [now, now],
    );
  }

  public async claim(
    target: EngineDeploymentTarget,
    operationId: string,
    owner: string,
    now: number,
    lockedUntil: number,
    operatorId: string,
    expectedOperationId?: string,
  ): Promise<EngineDeploymentReceipt | null> {
    const identity = {
      enrollmentId: target.enrollmentId,
      hostIdentity: engineDeploymentHostIdentity(target),
    };
    const intent = JSON.stringify({ ...identity, operatorId });
    const receipt: EngineDeploymentReceipt = {
      id: operationId,
      machineId: target.machineId,
      engine: "docker-engine",
      provider: "docker",
      phase: "running",
      nodeId: null,
      engineVersion: null,
      issue: null,
    };
    const written = await this.db.run(
      `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,owner_token,locked_until_ms,attempt_count,next_check_at_ms,created_at_ms,updated_at_ms)
       SELECT ?,m.id,m.machine_epoch,i.controller_epoch,'host_engine_deploy','docker-engine',?,'running',?,?,?, ?,?,1,?,?,?
         FROM machines m JOIN installations i ON i.singleton=1
         JOIN host_enrollments e ON e.machine_id=m.id AND e.id=? AND e.host_identity=?
       WHERE m.id=? AND m.source='local' AND m.host_os=?
           AND NOT EXISTS (SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
           AND NOT EXISTS (SELECT 1 FROM operations o JOIN nodes n ON n.id=o.node_id
             WHERE n.machine_id=m.id AND o.kind='node.engine_retire' AND n.backend_kind='docker'
               AND o.state IN('planned','running')
               AND (json_extract(o.intent_json,'$.action')='uninstall'
                 OR (json_type(o.intent_json,'$.action') IS NULL AND json_extract(o.intent_json,'$.managed')=1)
                 OR EXISTS(SELECT 1 FROM runtime_identities r,json_each(e.snapshot_json,'$.dockerEngines') native
                   WHERE r.id=n.runtime_identity_id
                     AND json_extract(native.value,'$.nativeId')=r.native_id
                     AND json_extract(native.value,'$.systemPackage')=1)))
           AND (? IS NULL OR (
             EXISTS (SELECT 1 FROM operations previous WHERE previous.id=? AND previous.dedup_key='docker-engine:'||m.id AND previous.state='running')
             AND NOT EXISTS(SELECT 1 FROM system_maintenance WHERE singleton=1 AND recovery_json IS NOT NULL)
           ))
       ON CONFLICT(dedup_key) DO UPDATE SET
         state='running', owner_token=excluded.owner_token, locked_until_ms=excluded.locked_until_ms,
         attempt_count=operations.attempt_count+1, updated_at_ms=excluded.updated_at_ms,
         intent_json=json_set(operations.intent_json,'$.operatorId',
           COALESCE(json_extract(operations.intent_json,'$.operatorId'),json_extract(excluded.intent_json,'$.operatorId'))),
         machine_epoch=excluded.machine_epoch, controller_epoch=excluded.controller_epoch,
         result_json=json_set(operations.result_json,'$.phase','running','$.issue',
           CASE WHEN operations.state='running' THEN json_extract(operations.result_json,'$.issue') END)
       WHERE operations.state<>'succeeded' AND operations.request_hash=excluded.request_hash
         AND (? IS NULL OR (operations.id=? AND operations.state='running'))
         AND (operations.owner_token IS NULL OR operations.locked_until_ms<=excluded.updated_at_ms
              OR operations.controller_epoch<excluded.controller_epoch)`,
      [
        operationId,
        "docker-engine:" + target.machineId,
        createHash("sha256").update(JSON.stringify(identity)).digest("hex"),
        intent,
        JSON.stringify(receipt),
        owner,
        lockedUntil,
        now,
        now,
        now,
        target.enrollmentId,
        engineDeploymentHostIdentity(target),
        target.machineId,
        target.os,
        expectedOperationId ?? null,
        expectedOperationId ?? null,
        expectedOperationId ?? null,
        expectedOperationId ?? null,
      ],
    );
    return Number(written.changes) === 1 ? this.status(target.machineId) : null;
  }

  public async connection(
    nativeId: string,
  ): Promise<EngineConnectionOwner | undefined> {
    const row = await this.db.get<{
      id: string;
      node_id: string | null;
      revision_id: string;
      machine_id: string | null;
      ownership: EngineConnectionOwner["ownership"] | null;
    }>(
      `SELECT c.id,n.id AS node_id,COALESCE(n.machine_id,e.machine_id) AS machine_id,cr.id AS revision_id,
          CASE WHEN json_extract(cr.config_json,'$.transport')='device'
            THEN CASE WHEN EXISTS(SELECT 1 FROM engine_installations installed
                WHERE installed.runtime_identity_id=r.id AND installed.enrollment_id=e.id)
              THEN 'managed' ELSE 'attached' END
          END AS ownership
         FROM runtime_identities r
         JOIN provider_connections c ON c.runtime_identity_id=r.id AND c.backend_kind='docker' AND c.enabled=1
         JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=r.id
         LEFT JOIN nodes n ON n.runtime_identity_id=r.id AND n.provider_connection_id=c.id
         LEFT JOIN host_enrollments e ON e.id=cr.provider_endpoint_id
        WHERE r.backend_kind='docker' AND r.native_kind='docker_engine' AND r.native_id=?
          AND (
            (cr.endpoint_ref LIKE 'ssh://%' AND json_extract(cr.config_json,'$.transport')='ssh'
             AND json_extract(cr.evidence_json,'$.transport')='ssh' AND cr.secret_version_ref IS NOT NULL)
            OR (cr.endpoint_ref='device://'||e.id AND json_extract(cr.config_json,'$.transport')='device'
             AND json_extract(cr.evidence_json,'$.transport')='device' AND e.host_identity IS NOT NULL)
          )
          AND (n.id IS NULL OR e.machine_id IS NULL OR n.machine_id=e.machine_id)
        ORDER BY (n.id IS NOT NULL) DESC,c.id LIMIT 1`,
      [nativeId],
    );
    if (
      !row ||
      (!(await this.bindings.dockerDeviceRevision(row.revision_id)) &&
        !(await this.bindings.dockerSshRevision(row.revision_id)))
    )
      return undefined;
    return {
      connectionId: row.id,
      provider: "docker",
      nodeId: row.node_id,
      machineId: row.machine_id,
      ...(row.ownership ? { ownership: row.ownership } : {}),
    };
  }

  public async wait(
    receipt: EngineDeploymentReceipt,
    owner: string,
    now: number,
  ): Promise<void> {
    const written = await this.db.run(
      `UPDATE operations SET result_json=?,owner_token=NULL,locked_until_ms=NULL,next_check_at_ms=?,updated_at_ms=?,version=version+1
        WHERE id=? AND machine_id=? AND owner_token=? AND kind='host_engine_deploy'
          AND machine_epoch=(SELECT machine_epoch FROM machines WHERE id=?)
          AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
      [
        JSON.stringify(receipt),
        now,
        now,
        receipt.id,
        receipt.machineId,
        owner,
        receipt.machineId,
      ],
    );
    if (Number(written.changes) !== 1) throw new ApplicationError("conflict");
  }

  public async finish(
    receipt: EngineDeploymentReceipt,
    owner: string,
    now: number,
  ): Promise<void> {
    const written = await this.db.run(
      `UPDATE operations SET state=?,result_json=?,owner_token=NULL,locked_until_ms=NULL,updated_at_ms=?,version=version+1
        WHERE id=? AND machine_id=? AND owner_token=? AND kind='host_engine_deploy'
          AND machine_epoch=(SELECT machine_epoch FROM machines WHERE id=?)
          AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
      [
        receipt.phase === "registered"
          ? "succeeded"
          : receipt.phase === "failed"
            ? "failed"
            : "unknown",
        JSON.stringify(receipt),
        now,
        receipt.id,
        receipt.machineId,
        owner,
        receipt.machineId,
      ],
    );
    if (Number(written.changes) !== 1) throw new ApplicationError("conflict");
  }
}
