import { debitRecoveredHostCapacity } from "../execution/recovered-host-capacity.js";
import {
  availableVmAdoptionDevice as unusedDeviceMachine,
  consolidateUnusedDeviceMachine,
} from "../execution/vm-device-adoption.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { StorageError } from "../index.js";
import { randomUUID } from "node:crypto";
import {
  HostEnrollmentAttachmentSchema,
  HostInventorySnapshotSchema,
  type DeviceChannelState,
  type DeviceHostState,
  type DeviceHyperVRole,
  type HostInventorySnapshot,
  type DeviceEngineInventory,
} from "@hitchlet/contracts/admin";
import {
  acceptsDeviceReport,
  deviceSyncTimeoutMs,
  type HostEnrollmentFinder,
  type HostEnrollmentRecord,
  type HyperVRoleObservation,
} from "@hitchlet/inventory";
import type { Storage } from "../index.js";
import type { RunResult } from "../protocol.js";

interface EnrollmentRow {
  id: string;
  attachment_json: string | null;
  machine_id: string | null;
  management_secret_ref?: string | null;
  device_credential_hash: string | null;
  platform: string | null;
  retirement: "draining" | "retired" | null;
}

/** Stores device channel registrations and host inventory. */
export class SQLiteHostEnrollmentStore implements HostEnrollmentFinder {
  public constructor(private readonly db: Storage) {}

  /** An existing device can only renew its own certificate. */
  async allowsDeviceCertificate(
    identity: string,
    hash: string,
    openEnrollment: boolean,
  ): Promise<boolean> {
    const row = await this.db.get<{ allowed: number | bigint }>(
      `SELECT NOT EXISTS(SELECT 1 FROM host_retirements WHERE host_identity=?)
        AND (EXISTS(SELECT 1 FROM host_enrollments WHERE host_identity=? AND device_credential_hash=?)
          OR (? AND NOT EXISTS(SELECT 1 FROM host_enrollments WHERE host_identity=?))) AS allowed`,
      [identity, identity, hash, Number(openEnrollment), identity],
    );
    return Number(row?.allowed) === 1;
  }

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
        `SELECT e.*,json_extract(e.snapshot_json,'$.os') AS platform,(
          SELECT r.secret_version_ref FROM provider_connections pc
          JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.connection_id=pc.id
          WHERE pc.enabled=1 AND json_extract(r.config_json,'$.transport')='ssh'
            AND r.provider_endpoint_id=e.id AND json_extract(r.config_json,'$.attachment.identity')=e.host_identity
          ORDER BY pc.id LIMIT 1
        ) AS management_secret_ref,
        (SELECT CASE WHEN r.retired_at_ms IS NULL THEN 'draining' ELSE 'retired' END
          FROM host_retirements r WHERE r.enrollment_id=e.id) AS retirement
        FROM host_enrollments e WHERE e.${column}=?`,
        [id],
      ),
    );
  }

  /** Moves a newly enrolled service onto the original Machine selected by an administrator. */
  async bindExistingDevice(
    machineId: string,
    enrollmentId: string,
    actor: string,
    requestId: string,
    now: number,
  ): Promise<void> {
    const device = await this.find(enrollmentId);
    if (!device?.machineId) throw new ApplicationError("not_found");
    if (device.machineId === machineId) return;
    const sourceMachineId = device.machineId;
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE host_enrollments AS device SET machine_id=?
              WHERE device.id=? AND device.machine_id=? AND EXISTS(
                SELECT 1 FROM machines m JOIN machines source ON source.id=device.machine_id
                WHERE m.id=? AND m.source='local' AND json_extract(m.management_json,'$.deviceBindingRequired')=1
                  AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
                  AND NOT EXISTS(SELECT 1 FROM host_enrollments occupied WHERE occupied.machine_id=m.id)
                  AND ${unusedDeviceMachine})`,
          params: [machineId, enrollmentId, sourceMachineId, machineId],
          expectChanges: 1,
        },
        ...consolidateUnusedDeviceMachine(
          machineId,
          sourceMachineId,
          enrollmentId,
          now,
        ),
        debitRecoveredHostCapacity(enrollmentId, now),
        {
          kind: "run",
          sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json)
            VALUES('consumer',?,'device.bound_to_machine','machine',?,?,?,json_object('enrollmentId',?))`,
          params: [actor, machineId, requestId, now, enrollmentId],
        },
      ]);
    } catch (error) {
      if (
        error instanceof StorageError &&
        (error.code === "STORAGE_CAS_FAILED" ||
          error.code === "STORAGE_CONSTRAINT")
      ) {
        if ((await this.find(enrollmentId))?.machineId === machineId) return;
        throw new ApplicationError("conflict");
      }
      throw error;
    }
  }

  /** Binds the first authenticated service connection and publishes its machine. */
  public async connectDevice(
    identity: string,
    credentialHash: string,
    snapshot: HostInventorySnapshot,
    displayName: string,
    now: number,
    host?: DeviceHostState,
    allowFirstEnrollment = true,
    hypervRole?: DeviceHyperVRole,
  ): Promise<{ enrollmentId?: string; state: DeviceChannelState }> {
    const row = await this.db.get<{ id: string }>(
      `INSERT INTO host_enrollments(id,host_identity,device_credential_hash)
       SELECT ?,?,?
       WHERE NOT EXISTS(SELECT 1 FROM host_retirements WHERE host_identity=?)
       AND (? OR EXISTS(SELECT 1 FROM host_enrollments WHERE host_identity=? AND device_credential_hash=?))
       ON CONFLICT(host_identity) DO UPDATE SET host_identity=excluded.host_identity
       WHERE host_enrollments.device_credential_hash=excluded.device_credential_hash
       RETURNING id`,
      [
        randomUUID(),
        identity,
        credentialHash,
        identity,
        Number(allowFirstEnrollment),
        identity,
        credentialHash,
      ],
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
            state: await this.syncDevice(retired.id, now, snapshot, host),
          }
        : { state: { type: "denied" } };
    }
    await this.publish(row.id, identity, snapshot, displayName, now);
    return {
      enrollmentId: row.id,
      state: await this.syncDevice(
        row.id,
        now,
        snapshot,
        host,
        undefined,
        hypervRole,
      ),
    };
  }

  public async syncDevice(
    enrollmentId: string,
    now: number,
    snapshot?: HostInventorySnapshot,
    host?: DeviceHostState,
    engines?: DeviceEngineInventory,
    hypervRole?: DeviceHyperVRole,
  ): Promise<DeviceChannelState> {
    const row = await this.db.get<{
      machine_id: string;
      device_cut_boot_id: string | null;
      device_cut_at_ms: bigint | null;
      device_last_seen_at_ms: bigint | null;
    }>(
      `SELECT machine_id,device_cut_boot_id,device_cut_at_ms,device_last_seen_at_ms
       FROM host_enrollments WHERE id=? AND machine_id IS NOT NULL`,
      [enrollmentId],
    );
    if (!row) return { type: "denied" };
    const boot = host?.bootId ?? null;
    const presence = host?.presence ?? "unknown";
    const accepted = acceptsDeviceReport(
      row.device_cut_at_ms === null ? null : Number(row.device_cut_at_ms),
      row.device_cut_boot_id,
      row.device_last_seen_at_ms === null
        ? null
        : Number(row.device_last_seen_at_ms),
      now,
      boot,
      !!snapshot,
    );
    const reportFence = `id=? AND machine_id=? AND device_cut_at_ms IS ?
      AND (device_last_seen_at_ms IS NULL OR device_last_seen_at_ms<=?) AND ?`;
    const reportParams = [
      enrollmentId,
      row.machine_id,
      row.device_cut_at_ms,
      now,
      Number(accepted),
    ];
    const archived = `EXISTS(SELECT 1 FROM host_retirements r
      WHERE r.enrollment_id=host_enrollments.id AND r.retired_at_ms IS NOT NULL)`;
    // Read retirement and admission under the same write lock as the observation.
    // An archived enrollment can report cleanup presence while its inventory stays historical.
    const [, report, reply] = await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE machines SET observed_power='on',
       energy_idle_since_ms=CASE WHEN (usage_mode='shared' AND ?<>'absent') OR EXISTS(
          SELECT 1 FROM host_enrollments WHERE id=? AND
           (device_boot_id IS NOT ? OR device_last_seen_at_ms IS NULL OR device_last_seen_at_ms<=?))
          THEN NULL ELSE energy_idle_since_ms END,
       power_lifecycle=CASE WHEN power_lifecycle IN ('off_expected','off_confirmed','unknown') THEN 'idle' ELSE power_lifecycle END,
       power_stop_reason=CASE WHEN power_lifecycle IN ('off_expected','off_confirmed','unknown') THEN NULL ELSE power_stop_reason END
       WHERE id=(SELECT machine_id FROM host_enrollments WHERE ${reportFence})
        AND power_review_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=machines.id AND r.retired_at_ms IS NOT NULL)`,
        params: [
          presence,
          enrollmentId,
          boot,
          now - deviceSyncTimeoutMs,
          ...reportParams,
        ],
      },
      {
        kind: "run",
        sql: `UPDATE host_enrollments SET device_last_seen_at_ms=?,
        device_boot_seen_at_ms=CASE WHEN ? IS NULL THEN NULL WHEN device_boot_id=? THEN device_boot_seen_at_ms ELSE ? END,
        device_boot_id=?,device_presence=?,snapshot_json=CASE WHEN ${archived} THEN snapshot_json ELSE (
          SELECT CASE
            WHEN role IS NULL OR json_extract(next_snapshot,'$.os') IS NOT 'windows'
              THEN next_snapshot
            ELSE json_set(next_snapshot,
              '$.backends',json((
                SELECT json_group_array(value) FROM (
                  SELECT value FROM json_each(next_snapshot,'$.backends') WHERE value<>'hyperv'
                  UNION ALL SELECT 'hyperv' WHERE role='enabled' OR
                    (role='unobserved' AND json_extract(snapshot_json,'$.hypervRole')='enabled')
                )
              )),
              '$.hypervRole',CASE
                WHEN role IN ('enabled','disabled') THEN role
                ELSE json_extract(snapshot_json,'$.hypervRole')
              END,
              '$.hypervObservedAtMs',CASE
                WHEN role IN ('enabled','disabled') THEN ?
                ELSE json_extract(snapshot_json,'$.hypervObservedAtMs')
              END)
            END
          FROM (SELECT COALESCE(json_patch(snapshot_json,?),?,snapshot_json) AS next_snapshot, ? AS role)
        ) END
        WHERE ${reportFence} AND (NOT ${archived} OR EXISTS(
          SELECT 1 FROM allocations a WHERE a.machine_id=host_enrollments.machine_id AND a.cleanup_status<>'complete'
        ))`,
        params: [
          now,
          boot,
          boot,
          now,
          boot,
          presence,
          now,
          engines
            ? JSON.stringify({
                ...engines,
                dockerEngines: engines.dockerEngines ?? [],
                enginesObservedAtMs: now,
              })
            : null,
          snapshot
            ? JSON.stringify({ ...snapshot, enginesObservedAtMs: now })
            : null,
          hypervRole ?? (engines || snapshot ? "unobserved" : null),
          ...reportParams,
        ],
      },
      {
        kind: "get",
        sql: `SELECT m.id AS machine_id,m.admission,r.retired_at_ms,
          EXISTS(SELECT 1 FROM allocations a WHERE a.machine_id=m.id AND a.cleanup_status<>'complete') AS cleanup_pending
         FROM host_enrollments e JOIN machines m ON m.id=e.machine_id
         LEFT JOIN host_retirements r ON r.enrollment_id=e.id
         WHERE e.id=?`,
        params: [enrollmentId],
      },
    ]);
    const state = reply as
      | {
          machine_id: string;
          admission: "enabled" | "disabled" | "draining";
          retired_at_ms: bigint | null;
          cleanup_pending: bigint;
        }
      | undefined;
    if (!state) return { type: "denied" };
    const retired = state.retired_at_ms !== null;
    if (retired && state.cleanup_pending === 0n) return { type: "retired" };
    if ((report as RunResult).changes === 0n) return { type: "denied" };
    return {
      type: "state",
      machineId: state.machine_id,
      admission: retired ? "disabled" : state.admission,
      ...(retired ? { cleanupOnly: true } : {}),
    };
  }

  private async publish(
    enrollmentId: string,
    identity: string,
    snapshot: HostInventorySnapshot,
    displayName: string,
    time: number,
  ): Promise<void> {
    const machineId = randomUUID();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO machines(id,name,source,usage_mode,host_os,architecture,admission,desired_power,observed_power,power_lifecycle,capabilities_json,management_json,created_at_ms,updated_at_ms)
          SELECT ?,?,'local','dedicated',?,?,'enabled','on','on','idle','{}','{}',?,?
          FROM host_enrollments WHERE id=? AND machine_id IS NULL`,
        params: [
          machineId,
          displayName,
          snapshot.os,
          snapshot.architecture,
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
          FROM host_enrollments e CROSS JOIN prior_claims WHERE e.id=? AND e.machine_id IS NULL`,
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
        sql: "UPDATE host_enrollments SET machine_id=?,snapshot_json=?,recovery_cpu_millis=?,recovery_memory_mib=? WHERE id=? AND machine_id IS NULL",
        params: [
          machineId,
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
      device_last_seen_at_ms: bigint;
      hyperv_role: string | null;
      hyperv_role_observed_at_ms: bigint | number | null;
    }>(
      `SELECT json_remove(snapshot_json,'$.enginesObservedAtMs','$.hypervObservedAtMs','$.hypervRole') AS snapshot_json,
        device_last_seen_at_ms,
        json_extract(snapshot_json,'$.hypervRole') AS hyperv_role,
        json_extract(snapshot_json,'$.hypervObservedAtMs') AS hyperv_role_observed_at_ms
       FROM host_enrollments WHERE machine_id=? AND device_credential_hash IS NOT NULL AND device_last_seen_at_ms IS NOT NULL`,
      [machineId],
    );
    if (!row) return undefined;
    const role = row.hyperv_role;
    const observedAtMs = row.hyperv_role_observed_at_ms;
    const hypervRoleObservation: HyperVRoleObservation | null =
      (role === "enabled" || role === "disabled") && observedAtMs !== null
        ? { state: role, observedAtMs: Number(observedAtMs) }
        : null;
    return {
      snapshot: HostInventorySnapshotSchema.parse(
        JSON.parse(row.snapshot_json),
      ),
      lastSeenAtMs: Number(row.device_last_seen_at_ms),
      hypervRoleObservation,
    };
  }

  private read(
    row: EnrollmentRow | undefined,
  ): HostEnrollmentRecord | undefined {
    if (!row) return undefined;
    return {
      id: row.id,
      ...(row.device_credential_hash ? { deviceService: true } : {}),
      ...(row.platform === "linux" ||
      row.platform === "macos" ||
      row.platform === "windows"
        ? { platform: row.platform }
        : {}),
      ...(row.retirement ? { retirement: row.retirement } : {}),
      ...(row.management_secret_ref
        ? { managementSecretRef: row.management_secret_ref }
        : {}),
      attachment: row.attachment_json
        ? HostEnrollmentAttachmentSchema.parse(JSON.parse(row.attachment_json))
        : null,
      machineId: row.machine_id,
    };
  }
}
