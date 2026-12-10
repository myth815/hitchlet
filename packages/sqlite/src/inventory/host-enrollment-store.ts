import { randomUUID } from "node:crypto";
import {
  HostEnrollmentAttachmentSchema,
  HostInventorySnapshotSchema,
  type DeviceChannelState,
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
  attachment_json: string | null;
  machine_id: string | null;
  snapshot_json: string | null;
  management_secret_ref?: string | null;
  device_credential_hash: string | null;
  retirement: "draining" | "retired" | null;
}

/** Stores SSH bindings and publishes hosts after verification. */
export class SQLiteHostEnrollmentStore implements HostEnrollmentStore {
  public constructor(private readonly db: Storage) {}

  public async find(
    id: string,
    kind: "enrollment" | "machine" | "device" = "enrollment",
  ): Promise<HostEnrollmentRecord | undefined> {
    const column = {
      enrollment: "id",
      machine: "machine_id",
      device: "host_identity",
    }[kind];
    return this.read(
      await this.db.get<EnrollmentRow>(
        `SELECT e.*,(
          SELECT r.secret_version_ref FROM provider_connections pc
          JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.connection_id=pc.id
          WHERE pc.enabled=1 AND json_extract(r.config_json,'$.transport')='ssh'
            AND r.provider_endpoint_id=e.id AND json_extract(r.config_json,'$.attachment.identity')=e.host_identity
          ORDER BY pc.id LIMIT 1
        ) AS management_secret_ref,
        COALESCE(
          (SELECT CASE WHEN r.retired_at_ms IS NULL THEN 'draining' ELSE 'retired' END FROM host_retirements r WHERE r.enrollment_id=e.id),
          (SELECT 'retired' FROM operations o WHERE o.kind='host.legacy_ssh_handoff'
             AND json_extract(o.intent_json,'$.legacyEnrollmentId')=e.id LIMIT 1)
        ) AS retirement
        FROM host_enrollments e WHERE e.${column}=?`,
        [id],
      ),
    );
  }

  public async claim(identity: string): Promise<string> {
    const claimed = await this.db.get<{ id: string }>(
      `INSERT INTO host_enrollments(id,host_identity) VALUES (?,?)
       ON CONFLICT(host_identity) DO UPDATE SET host_identity=excluded.host_identity
       RETURNING id`,
      [randomUUID(), identity],
    );
    if (!claimed) throw new Error("Device enrollment record is unavailable");
    return claimed.id;
  }

  /** Adds machine, disabled capacity and verified snapshot in the same write transaction. */
  public async complete(
    record: HostEnrollmentRecord,
    attachment: HostEnrollmentAttachment,
    snapshot: HostInventorySnapshot,
    displayName: string,
  ): Promise<void> {
    await this.publish(
      record.id,
      attachment.identity,
      snapshot,
      displayName,
      attachment,
    );
  }

  /** Binds the first authenticated service connection and publishes its machine. */
  public async connectDevice(
    identity: string,
    credentialHash: string,
    snapshot: HostInventorySnapshot,
    displayName: string,
    now: number,
  ): Promise<{ enrollmentId?: string; state: DeviceChannelState }> {
    const row = await this.db.get<{ id: string }>(
      `INSERT INTO host_enrollments(id,host_identity,device_credential_hash)
       SELECT ?,?,?
       WHERE NOT EXISTS(SELECT 1 FROM host_retirements WHERE host_identity=?)
       ON CONFLICT(host_identity) DO UPDATE SET host_identity=excluded.host_identity
       WHERE host_enrollments.device_credential_hash=excluded.device_credential_hash
       RETURNING id`,
      [randomUUID(), identity, credentialHash, identity],
    );
    if (!row) {
      const retired = await this.db.get<{ id: string }>(
        `SELECT e.id FROM host_retirements r JOIN host_enrollments e ON e.id=r.enrollment_id
         WHERE r.host_identity=? AND r.retired_at_ms IS NOT NULL AND e.device_credential_hash=?`,
        [identity, credentialHash],
      );
      return retired
        ? {
            enrollmentId: retired.id,
            state: await this.syncDevice(retired.id, credentialHash, now),
          }
        : { state: { type: "denied" } };
    }
    await this.publish(row.id, identity, snapshot, displayName, null);
    return {
      enrollmentId: row.id,
      state: await this.syncDevice(row.id, credentialHash, now, snapshot),
    };
  }

  public async syncDevice(
    enrollmentId: string,
    credentialHash: string,
    now: number,
    snapshot?: HostInventorySnapshot,
  ): Promise<DeviceChannelState> {
    const row = await this.db.get<{
      machine_id: string;
      admission: "enabled" | "disabled" | "draining";
      retired_at_ms: number | null;
      cleanup_pending: bigint;
    }>(
      `SELECT m.id AS machine_id,m.admission,r.retired_at_ms,
        EXISTS(SELECT 1 FROM allocations a WHERE a.machine_id=m.id AND a.cleanup_status<>'complete') AS cleanup_pending
       FROM host_enrollments e JOIN machines m ON m.id=e.machine_id
       LEFT JOIN host_retirements r ON r.enrollment_id=e.id
       WHERE e.id=? AND e.device_credential_hash=?`,
      [enrollmentId, credentialHash],
    );
    if (!row) return { type: "denied" };
    const archived = row.retired_at_ms !== null;
    if (archived && row.cleanup_pending === 0n) return { type: "retired" };
    await this.db.run(
      `UPDATE host_enrollments SET device_last_seen_at_ms=?,
        snapshot_json=COALESCE(?,snapshot_json) WHERE id=?`,
      [
        now,
        !archived && snapshot ? JSON.stringify(snapshot) : null,
        enrollmentId,
      ],
    );
    return {
      type: "state",
      machineId: row.machine_id,
      admission: archived ? "disabled" : row.admission,
      ...(archived ? { cleanupOnly: true } : {}),
    };
  }

  private async publish(
    enrollmentId: string,
    identity: string,
    snapshot: HostInventorySnapshot,
    displayName: string,
    attachment: HostEnrollmentAttachment | null,
  ): Promise<void> {
    const time = attachment ? Date.parse(snapshot.collectedAt) : Date.now();
    const machineId = randomUUID();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,admission,desired_power,observed_power,power_lifecycle,capabilities_json,management_json,created_at_ms,updated_at_ms)
          SELECT ?,?,'local','shared',?,?,?,'on',?,?,'{}','{}',?,?
          FROM host_enrollments WHERE id=? AND machine_id IS NULL AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.kind='host.legacy_ssh_handoff' AND json_extract(o.intent_json,'$.legacyEnrollmentId')=host_enrollments.id)`,
        params: [
          machineId,
          displayName,
          snapshot.os,
          snapshot.architecture,
          attachment ? "disabled" : "enabled",
          attachment ? "unknown" : "on",
          attachment ? "unknown" : "idle",
          time,
          time,
          enrollmentId,
        ],
      },
      {
        kind: "run",
        sql: `WITH prior_claims AS (
          SELECT COALESCE(sum(c.cpu_millis),0) AS cpu, COALESCE(sum(c.memory_mib),0) AS memory
          FROM host_retirements r JOIN capacity_pools p ON p.machine_id=r.machine_id AND p.parent_allocation_id IS NULL
          JOIN capacity_claims c ON c.pool_id=p.id AND c.state<>'released'
          WHERE r.host_identity=? AND r.retired_at_ms IS NOT NULL
        )
        INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms)
          SELECT ?,?,max(0,?-prior_claims.cpu),max(0,?-prior_claims.memory),0,?,?
          FROM host_enrollments e CROSS JOIN prior_claims WHERE e.id=? AND e.machine_id IS NULL AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.kind='host.legacy_ssh_handoff' AND json_extract(o.intent_json,'$.legacyEnrollmentId')=e.id)`,
        params: [
          identity,
          machineId,
          machineId,
          snapshot.logicalCpu * 1000,
          snapshot.memoryMiB,
          time,
          time,
          enrollmentId,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE host_enrollments SET machine_id=?,attachment_json=?,snapshot_json=?,recovery_cpu_millis=?,recovery_memory_mib=? WHERE id=? AND machine_id IS NULL AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.kind='host.legacy_ssh_handoff' AND json_extract(o.intent_json,'$.legacyEnrollmentId')=host_enrollments.id)",
        params: [
          machineId,
          attachment ? JSON.stringify(attachment) : null,
          JSON.stringify(snapshot),
          snapshot.logicalCpu * 1000,
          snapshot.memoryMiB,
          enrollmentId,
        ],
      },
    ]);
  }

  public async deviceInventory(machineId: string) {
    const row = await this.db.get<{
      snapshot_json: string;
      device_last_seen_at_ms: number;
    }>(
      `SELECT snapshot_json,device_last_seen_at_ms FROM host_enrollments
       WHERE machine_id=? AND host_identity IS NOT NULL AND device_last_seen_at_ms IS NOT NULL`,
      [machineId],
    );
    return row
      ? {
          snapshot: HostInventorySnapshotSchema.parse(
            JSON.parse(row.snapshot_json),
          ),
          lastSeenAtMs: Number(row.device_last_seen_at_ms),
        }
      : undefined;
  }

  public async refresh(
    machineId: string,
    snapshot: HostInventorySnapshot,
  ): Promise<void> {
    await this.db.run(
      "UPDATE host_enrollments SET snapshot_json=? WHERE machine_id=? AND host_identity IS NOT NULL",
      [JSON.stringify(snapshot), machineId],
    );
  }

  private read(
    row: EnrollmentRow | undefined,
  ): HostEnrollmentRecord | undefined {
    if (!row) return undefined;
    return {
      id: row.id,
      ...(row.device_credential_hash ? { deviceService: true } : {}),
      ...(row.retirement ? { retirement: row.retirement } : {}),
      ...(row.management_secret_ref
        ? { managementSecretRef: row.management_secret_ref }
        : {}),
      attachment: row.attachment_json
        ? HostEnrollmentAttachmentSchema.parse(JSON.parse(row.attachment_json))
        : null,
      machineId: row.machine_id,
      snapshot: row.snapshot_json
        ? HostInventorySnapshotSchema.parse(JSON.parse(row.snapshot_json))
        : null,
    };
  }
}
