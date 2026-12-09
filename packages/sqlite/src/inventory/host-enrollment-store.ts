import {
  HostEnrollmentAttachmentSchema,
  HostInventorySnapshotSchema,
  type HostEnrollmentAttachment,
  type HostInventorySnapshot,
} from "@hitchlet/contracts/admin";
import type {
  HostEnrollmentRecord,
  HostEnrollmentStore,
} from "@hitchlet/inventory";
import type { Storage } from "../index.js";

interface EnrollmentRow {
  id: string;
  operator_id: string;
  display_name: string | null;
  token_hash: string;
  expires_at_ms: number | bigint;
  host_identity: string | null;
  attachment_json: string | null;
  destination_json: string | null;
  error: HostEnrollmentRecord["error"];
  machine_id: string | null;
  snapshot_json: string | null;
  management_secret_ref?: string | null;
}

/** Persists enrollment progress and publishes only verified hosts to inventory. */
export class SQLiteHostEnrollmentStore implements HostEnrollmentStore {
  public constructor(private readonly db: Storage) {}

  public async find(id: string): Promise<HostEnrollmentRecord | undefined> {
    return this.read(
      await this.db.get<EnrollmentRow>(
        `SELECT e.*,(
          SELECT r.secret_version_ref FROM provider_connections pc
          JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.connection_id=pc.id
          WHERE pc.enabled=1 AND json_extract(r.config_json,'$.transport')='ssh'
            AND r.provider_endpoint_id=e.id AND json_extract(r.config_json,'$.attachment.identity')=e.host_identity
          ORDER BY pc.id LIMIT 1
        ) AS management_secret_ref FROM host_enrollments e WHERE e.id=?`,
        [id],
      ),
    );
  }

  public async findInvitation(
    hash: string,
  ): Promise<HostEnrollmentRecord | undefined> {
    return this.read(
      await this.db.get<EnrollmentRow>(
        "SELECT * FROM host_enrollments WHERE token_hash=?",
        [hash],
      ),
    );
  }

  public async create(input: HostEnrollmentRecord): Promise<void> {
    await this.db.run(
      "INSERT INTO host_enrollments(id,operator_id,display_name,token_hash,expires_at_ms) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM machines WHERE id=?) ON CONFLICT(id) DO NOTHING",
      [
        input.id,
        input.operatorId,
        input.name,
        input.tokenHash,
        input.expiresAt,
        input.id,
      ],
    );
  }

  public async renew(
    id: string,
    previousExpiry: number,
    expiresAt: number,
    hash: string,
  ): Promise<void> {
    await this.db.run(
      "UPDATE host_enrollments SET expires_at_ms=?,token_hash=?,error=NULL WHERE id=? AND expires_at_ms=? AND machine_id IS NULL",
      [expiresAt, hash, id, previousExpiry],
    );
  }

  public async claim(
    id: string,
    identity: string,
    now: number,
  ): Promise<boolean> {
    const claimed = await this.db.run(
      "UPDATE host_enrollments SET host_identity=?,error=NULL WHERE id=? AND expires_at_ms>? AND (host_identity IS NULL OR host_identity=?) AND NOT EXISTS (SELECT 1 FROM host_enrollments WHERE host_identity=? AND id<>?)",
      [identity, id, now, identity, identity, id],
    );
    return Number(claimed.changes) === 1;
  }

  public async setDestination(
    id: string,
    host: string,
    port: number,
  ): Promise<void> {
    await this.db.run(
      "UPDATE host_enrollments SET destination_json=?,error=NULL WHERE id=? AND attachment_json IS NULL",
      [JSON.stringify({ host, port }), id],
    );
  }

  public async attach(
    id: string,
    attachment: HostEnrollmentAttachment,
  ): Promise<boolean> {
    const json = JSON.stringify(attachment);
    const result = await this.db.run(
      "UPDATE host_enrollments SET attachment_json=?,error=NULL WHERE id=? AND host_identity=? AND (attachment_json IS NULL OR attachment_json=?)",
      [json, id, attachment.identity, json],
    );
    return Number(result.changes) === 1;
  }

  public async failure(
    id: string,
    error: HostEnrollmentRecord["error"],
  ): Promise<void> {
    const condition =
      error === "bootstrap_failed"
        ? " AND attachment_json IS NULL AND machine_id IS NULL"
        : "";
    await this.db.run(
      "UPDATE host_enrollments SET error=? WHERE id=?" + condition,
      [error, id],
    );
  }

  /** Adds machine, disabled capacity and verified snapshot in the same write transaction. */
  public async complete(
    record: HostEnrollmentRecord,
    snapshot: HostInventorySnapshot,
  ): Promise<void> {
    const time = Date.parse(snapshot.collectedAt);
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,admission,desired_power,observed_power,power_lifecycle,capabilities_json,management_json,created_at_ms,updated_at_ms) VALUES(?,?,'local','shared',?,?,'disabled','on','unknown','unknown','{}','{}',?,?) ON CONFLICT(id) DO NOTHING",
        params: [
          record.id,
          snapshot.name,
          snapshot.os,
          snapshot.architecture,
          time,
          time,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
        params: [
          record.id,
          record.id,
          snapshot.logicalCpu * 1000,
          snapshot.memoryMiB,
          0,
          time,
          time,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE host_enrollments SET machine_id=?,snapshot_json=?,error=NULL WHERE id=? AND machine_id IS NULL",
        params: [record.id, JSON.stringify(snapshot), record.id],
      },
    ]);
  }

  public async refresh(
    machineId: string,
    snapshot: HostInventorySnapshot,
  ): Promise<void> {
    await this.db.run(
      "UPDATE host_enrollments SET snapshot_json=?,error=NULL WHERE machine_id=?",
      [JSON.stringify(snapshot), machineId],
    );
  }

  private read(
    row: EnrollmentRow | undefined,
  ): HostEnrollmentRecord | undefined {
    if (!row) return undefined;
    return {
      id: row.id,
      ...(row.management_secret_ref
        ? { managementSecretRef: row.management_secret_ref }
        : {}),
      operatorId: row.operator_id,
      name: row.display_name,
      tokenHash: row.token_hash,
      expiresAt: Number(row.expires_at_ms),
      identity: row.host_identity,
      attachment: row.attachment_json
        ? HostEnrollmentAttachmentSchema.parse(JSON.parse(row.attachment_json))
        : null,
      destination: row.destination_json
        ? (JSON.parse(
            row.destination_json,
          ) as HostEnrollmentRecord["destination"])
        : null,
      error: row.error,
      machineId: row.machine_id,
      snapshot: row.snapshot_json
        ? HostInventorySnapshotSchema.parse(JSON.parse(row.snapshot_json))
        : null,
    };
  }
}
