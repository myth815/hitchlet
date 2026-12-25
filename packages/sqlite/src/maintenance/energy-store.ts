import { SQLiteSmartPlugStore } from "../inventory/smart-plug-store.js";
import {
  usesExternalSupply,
  planAcRecovery,
  planWakeRoutes,
  type WakePeer,
} from "@hitchlet/maintenance";
import { prepareWakeAdmission } from "../tickets/machine-admission.js";
import { wakeDemandSql } from "../tickets/placement-conditions.js";
import { randomUUID } from "node:crypto";
import {
  AcRecoverySchema,
  PowerSettingsSchema,
  WolInterfacesSchema,
  type DevicePowerAction,
  type PowerSettings,
} from "@hitchlet/contracts/admin";
import {
  ApplicationError,
  notFound,
} from "@hitchlet/contracts/application-errors";
import {
  currentDeviceSync,
  devicePresence,
  loginProtection,
} from "@hitchlet/inventory";
import { plannedPowerOperation } from "./power-operation.js";
import { StorageError, type Storage } from "../index.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import {
  canRestartForEngine,
  type EnergyOperation,
  type EnergySnapshot,
  type HostPowerStore,
  type PlugRecord,
  type PowerIntent,
  type PowerMaterial,
} from "@hitchlet/power-control";

// A Windows role installation can keep the machine offline beyond the
// normal power command window. Only extend observation after dispatch.
const vmSetupRebootObservationMs = 300_000;

// The same projection is compared under the write lock before interruption. It covers
// children even where their pool belongs to another machine.
const material = `WITH RECURSIVE
 root(id) AS (VALUES(?)),
 affected(id) AS (SELECT id FROM root UNION
 SELECT pool.machine_id FROM affected parent JOIN allocations a ON a.machine_id=parent.id
 JOIN capacity_pools pool ON pool.parent_allocation_id=a.id WHERE a.cleanup_status<>'complete'),
 work AS (SELECT a.id FROM allocations a WHERE a.machine_id IN affected AND a.cleanup_status<>'complete'),
 unfinished(id) AS (
   SELECT NULL FROM capacity_claims c JOIN capacity_pools p ON p.id=c.pool_id
   WHERE p.machine_id IN affected AND c.state<>'released'
   UNION ALL
   SELECT o.id FROM operations o WHERE o.state IN ('planned','running','unknown') AND
     (o.machine_id IN affected AND (o.kind<>'environment.power' OR o.machine_id NOT IN root)
       OR o.node_id IN(SELECT id FROM nodes WHERE machine_id IN affected) OR o.allocation_id IN work)
 )
 SELECT json_object(
 'id',m.id,'version',m.version,'epoch',m.machine_epoch,'admission',m.admission,'usage',m.usage_mode,
 'enrollment',e.id,'seen',e.device_live_seen_at_ms,'boot',e.device_boot_id,'bootSeen',e.device_boot_seen_at_ms,
 'cutPending',e.device_cut_at_ms IS NOT NULL AND e.device_live_seen_at_ms IS NULL,
 'idle',m.energy_idle_since_ms,'reason',m.power_stop_reason,'lifecycle',m.power_lifecycle,
 'wolInterfaces',json_extract(e.snapshot_json,'$.wolInterfaces'),
 'reportedAcRecovery',json_extract(e.snapshot_json,'$.acRecovery'),
 'binding',(SELECT json_object('id',b.binding_id,'peripheralId',p.peripheral_id,'deviceId',p.device_id) FROM machine_plug_bindings b JOIN smart_plugs p USING(peripheral_id) WHERE b.machine_id=m.id),
 'review',m.power_review_id,'settings',json(m.energy_settings_json),
 'hosts',json((SELECT json_group_array(json_object('id',h.id,'mode',h.usage_mode,'seen',s.device_live_seen_at_ms,'presence',s.device_presence))
 FROM machines h LEFT JOIN host_enrollments s ON h.id=s.machine_id WHERE h.id IN affected ORDER BY h.id)),
 'allocations',(SELECT count(*) FROM work),
 'work',EXISTS(SELECT 1 FROM unfinished),
 'soleOperation',(SELECT min(id) FROM unfinished HAVING count(*)=1),
 'hold',EXISTS(SELECT 1 FROM holds h WHERE h.machine_id IN affected AND h.released_at_ms IS NULL AND (h.expires_at_ms IS NULL OR h.expires_at_ms>?))
 OR EXISTS(SELECT 1 FROM system_maintenance WHERE paused=1 OR recovery_json IS NOT NULL),
 'transition',(SELECT id FROM operations o WHERE o.machine_id=m.id AND o.kind='environment.power' AND o.state IN('planned','running','unknown')),
 'retired',EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
 ) AS material FROM machines m LEFT JOIN host_enrollments e ON e.machine_id=m.id AND e.device_credential_hash IS NOT NULL WHERE m.id IN root`;

/** Reconcile a required reboot with the power ledger on the original boot. */
export async function saveVmRestart(
  db: Storage,
  operationId: string,
  owner: string,
  now: number,
  sql: string,
  params: (string | number)[],
) {
  const target = await db.get<{ id: string; epoch: bigint; boot: string }>(
    `SELECT m.id, m.machine_epoch AS epoch, e.device_boot_id AS boot
     FROM operations o LEFT JOIN nodes n ON n.id=o.node_id
     JOIN machines m ON m.id=coalesce(o.machine_id,n.machine_id)
     JOIN host_enrollments e ON e.machine_id=m.id AND e.id=json_extract(o.intent_json,'$.enrollmentId')
     WHERE o.id=? AND o.owner_token=? AND m.usage_mode='dedicated'
       AND (o.machine_epoch IS NULL OR o.machine_epoch=m.machine_epoch)
       AND e.device_boot_id=json_extract(o.intent_json,'$.restartBoot')
       AND NOT EXISTS (
         SELECT 1 FROM operations power
         WHERE power.kind='environment.power' AND power.machine_id=m.id
           AND (power.state IN ('planned','running','unknown') OR (
             power.attempt_count>0 AND power.step_key='restart'
             AND json_extract(power.intent_json,'$.boot')=e.device_boot_id
             AND (json_extract(power.intent_json,'$.vmEngineOperationId')=o.id
               OR power.created_at_ms>=o.created_at_ms)
           ))
       )`,
    [operationId, owner],
  );
  const snapshot = target
    ? await new SQLiteEnergyStore(db).read(target.id, now)
    : undefined;
  if (
    !target ||
    !snapshot ||
    snapshot.boot !== target.boot ||
    snapshot.usage !== "dedicated" ||
    !canRestartForEngine(snapshot, operationId)
  ) {
    await db.run(sql, params);
    return;
  }
  await db.batchTransaction([
    { kind: "run", sql, params, expectChanges: 1 },
    plannedPowerOperation(
      randomUUID(),
      { id: target.id, epoch: Number(target.epoch), now },
      {
        action: "restart",
        origin: "vm_engine",
        boot: target.boot,
        vmEngineOperationId: operationId,
      },
    ),
  ]);
}

export class SQLiteEnergyStore implements HostPowerStore {
  readonly plugs: SQLiteSmartPlugStore;
  constructor(private readonly db: Storage) {
    this.plugs = new SQLiteSmartPlugStore(db);
  }
  async read(id: string, now: number): Promise<EnergySnapshot> {
    const record = await this.db.get<{ material: string }>(material, [id, now]);
    if (!record) throw notFound();
    const data: PowerMaterial = JSON.parse(record.material);
    const policy = PowerSettingsSchema.parse(data.settings);
    const plug = data.binding
      ? await this.plugs.get(data.binding.peripheralId)
      : null;
    const reportedAcRecovery = AcRecoverySchema.nullable().parse(
      data.reportedAcRecovery,
    );
    const wakePlan = planWakeRoutes(
      policy.wol,
      WolInterfacesSchema.parse(data.wolInterfaces ?? []),
    );
    const hosts = data.hosts.map((h) => ({
      id: h.id,
      mode: h.mode,
      presence: devicePresence(h.seen, h.presence, now),
    }));
    return {
      ...data,
      wakePlan,
      material: record.material,
      now,
      settings: policy,
      reportedAcRecovery,
      acPlan: planAcRecovery(reportedAcRecovery, policy.acRecoveryFallback),
      plug: plug?.bindingId === data.binding?.id ? plug : null,
      online: currentDeviceSync({ lastSeenAtMs: data.seen, nowMs: now }),
      protection: loginProtection(hosts),
      descendantProtection: loginProtection(hosts.filter((h) => h.id !== id)),
    };
  }
  async wakePeers(targetId: string, now: number): Promise<WakePeer[]> {
    const rows = await this.db.all<{
      machineId: string;
      enrollmentId: string;
      name: string;
      energySaving: bigint | null;
      seen: bigint;
      interfaces: string;
    }>(
      `SELECT m.id AS machineId, e.id AS enrollmentId, m.name,
      json_extract(m.energy_settings_json,'$.energySaving') AS energySaving,
      e.device_live_seen_at_ms AS seen, json_extract(e.snapshot_json,'$.wolInterfaces') AS interfaces
      FROM machines t JOIN machines m ON m.site_id=t.site_id AND m.id<>t.id
      JOIN host_enrollments e ON e.machine_id=m.id
      WHERE t.id=? AND e.device_credential_hash IS NOT NULL AND e.device_live_seen_at_ms IS NOT NULL
      AND json_array_length(e.snapshot_json,'$.wolInterfaces')>0
      AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.machine_id=m.id AND o.kind='environment.power'
        AND o.state IN ('planned','running','unknown'))`,
      [targetId],
    );
    return rows
      .filter((row) =>
        currentDeviceSync({ lastSeenAtMs: Number(row.seen), nowMs: now }),
      )
      .map((row) => ({
        machineId: row.machineId,
        enrollmentId: row.enrollmentId,
        name: row.name,
        energySaving: !!row.energySaving,
        interfaces: WolInterfacesSchema.parse(JSON.parse(row.interfaces)),
      }));
  }
  async targets(): Promise<{ id: string }[]> {
    const rows = await this.db.all<{ id: string }>(`SELECT m.id FROM machines m
   WHERE EXISTS(SELECT 1 FROM machine_plug_bindings b WHERE b.machine_id=m.id) OR
    (NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id) AND json_extract(m.energy_settings_json,'$.energySaving')=1)
    OR EXISTS(SELECT 1 FROM operations o WHERE o.kind='environment.power' AND o.machine_id=m.id AND o.state IN('planned','running','unknown'))`);
    return rows.map((row) => ({ id: String(row.id) }));
  }
  async save(s: EnergySnapshot, settings: PowerSettings): Promise<void> {
    const row = await this.db.run(
      `UPDATE machines SET energy_settings_json=?,energy_idle_since_ms=CASE WHEN json_extract(energy_settings_json,'$.energySaving')=1 AND ? THEN energy_idle_since_ms ELSE NULL END,
     updated_at_ms=max(updated_at_ms,?),version=version+1 WHERE id=? AND version=? AND power_review_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM host_retirements WHERE machine_id=machines.id)`,
      [
        JSON.stringify(PowerSettingsSchema.parse(settings)),
        Number(settings.energySaving),
        s.now,
        s.id,
        s.version,
      ],
    );
    if (!row.changes) throw new ApplicationError("conflict");
  }
  async abandon(
    machineId: string,
    peripheralId: string,
    bindingId: string,
    operationId: string,
    actor: string,
    now: number,
  ): Promise<void> {
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE operations SET state='cancelled',version=version+1,updated_at_ms=?,
     result_json=json_set(result_json,'$.stage','abandoned','$.closedBy',?) WHERE id=? AND kind='environment.power'
     AND machine_id=? AND state IN ('running','unknown') AND json_extract(result_json,'$.plugBindingId')=?`,
          params: [now, actor, operationId, machineId, bindingId],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `DELETE FROM machine_plug_bindings WHERE machine_id=? AND peripheral_id=? AND binding_id=?`,
          params: [machineId, peripheralId, bindingId],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE machines SET power_lifecycle='unknown',observed_power='unknown',power_stop_reason=NULL,power_cycle_id=NULL,
     power_transition_id=NULL,power_transition_deadline_ms=NULL,shutdown_accepted_at_ms=NULL,wake_not_before_ms=NULL,energy_idle_since_ms=NULL,
     version=version+1 WHERE id=? AND power_transition_id=?`,
          params: [machineId, operationId],
        },
        {
          kind: "run",
          sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json)
     VALUES('consumer',?,'power.abandoned','operation',?,?,?,?)`,
          params: [
            actor,
            operationId,
            randomUUID(),
            now,
            JSON.stringify({ peripheralId, bindingId, machineId }),
          ],
        },
      ]);
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        throw new ApplicationError("conflict");
      throw error;
    }
  }
  async idle(s: EnergySnapshot, since: number | null): Promise<void> {
    if (s.idle === since) return;
    await this.db.run(
      `UPDATE machines SET energy_idle_since_ms=? WHERE id=? AND (${material})=?`,
      [since, s.id, s.id, s.now, s.material],
    );
  }
  async begin(
    s: EnergySnapshot,
    action: DevicePowerAction,
    origin: "manual" | "energy",
    vmEngineOperationId?: string,
  ): Promise<string> {
    const id = randomUUID();
    const intent: PowerIntent = {
      action,
      origin,
      boot: s.boot,
      ...(vmEngineOperationId ? { vmEngineOperationId } : {}),
      ...(usesExternalSupply(action)
        ? { bindingId: s.binding?.id ?? null }
        : {}),
    };
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE machines SET version=version WHERE id=? AND (${material})=?`,
          params: [s.id, s.id, s.now, s.material],
          expectChanges: 1,
        },
        { ...plannedPowerOperation(id, s, intent), expectChanges: 1 },
      ]);
    } catch (error) {
      if (
        error instanceof StorageError &&
        ["STORAGE_CAS_FAILED", "STORAGE_CONSTRAINT"].includes(error.code)
      )
        throw new ApplicationError("conflict");
      throw error;
    }
    return id;
  }
  async operation(
    id: string,
    now: number,
  ): Promise<EnergyOperation | undefined> {
    const row = await this.db.get<{
      machine_id: string;
      state: string;
      intent_json: string;
      deadline_ms: bigint;
      created_at_ms: bigint;
      accepted: bigint;
      wanted: bigint;
      stage: string | null;
      plugBindingId: string | null;
      plugDid: string | null;
    }>(
      `SELECT machine_id,state,intent_json,deadline_ms,created_at_ms,
    coalesce(json_extract(result_json,'$.accepted'),0) accepted,json_extract(result_json,'$.stage') stage,json_extract(result_json,'$.plugBindingId') plugBindingId,json_extract(result_json,'$.plugDid') plugDid,
    EXISTS(SELECT 1 FROM tickets t JOIN json_each(o.result_json,'$.waiting') w ON w.value=t.id
       WHERE t.phase='queued' AND t.queue_deadline_ms>?) wanted
    FROM operations o WHERE id=? AND kind='environment.power' AND state IN('planned','running','unknown')`,
      [now, id],
    );
    if (!row) return;
    return {
      id,
      machineId: row.machine_id,
      state: row.state,
      intent: JSON.parse(row.intent_json),
      deadline: Number(row.deadline_ms),
      created: Number(row.created_at_ms),
      accepted: !!row.accepted,
      wanted: !!row.wanted,
      stage: row.stage,
      plugBindingId: row.plugBindingId,
      plugDid: row.plugDid,
    };
  }
  async dispatch(s: EnergySnapshot, op: EnergyOperation): Promise<boolean> {
    return this.commitDispatch(s, op, "planned");
  }
  // A relay read or power-on can take seconds. Reuse the dispatch decision
  // after that I/O if a separate WOL packet is still needed.
  async recheckWake(s: EnergySnapshot, op: EnergyOperation): Promise<boolean> {
    return this.commitDispatch(s, op, "running");
  }
  private async commitDispatch(
    s: EnergySnapshot,
    op: EnergyOperation,
    from: "planned" | "running",
  ) {
    // Persist restoration responsibility and frozen binding before a cut. Never re-send a running operation.
    const first = from === "planned";
    const target = usesExternalSupply(op.intent.action) ? s.binding : null;
    const demand =
      op.intent.origin === "demand"
        ? await prepareWakeAdmission(this.db, op.id, s.id, s.now)
        : null;
    try {
      await this.db.batchTransaction([
        ...(demand ? [demand.fence] : []),
        {
          kind: "run",
          sql: `UPDATE operations SET ${
            first
              ? `state='running',attempt_count=attempt_count+1,
    result_json=json_set(result_json,'$.stage',?,'$.plugBindingId',?,'$.plugDid',?),version=version+1,updated_at_ms=?`
              : "version=version"
          }
    WHERE id=? AND machine_id=? AND machine_epoch=? AND state=? AND deadline_ms>max(?,${sqliteCurrentTimeMs})
    AND (${material})=? AND NOT EXISTS(SELECT 1 FROM host_retirements WHERE machine_id=?)
    AND (json_extract(intent_json,'$.vmEngineOperationId') IS NULL OR EXISTS(
      SELECT 1 FROM operations engine WHERE engine.id=json_extract(operations.intent_json,'$.vmEngineOperationId')
        AND json_extract(engine.intent_json,'$.enrollmentId')=?
        AND ((engine.kind='host_vm_engine_setup' AND engine.machine_id=operations.machine_id
          AND json_extract(engine.result_json,'$.provider')='hyperv'
          AND json_extract(engine.result_json,'$.phase')='restart_required')
          OR (engine.kind='node.engine_retire' AND json_extract(engine.intent_json,'$.action')='uninstall'
          AND json_extract(engine.intent_json,'$.provider')='hyperv'
          AND json_extract(engine.result_json,'$.phase')='waiting_for_restart'
          AND EXISTS(SELECT 1 FROM nodes n WHERE n.id=engine.node_id AND n.machine_id=operations.machine_id)))
    ))
    AND (json_extract(intent_json,'$.origin')<>'demand' OR ${wakeDemandSql})`,
          params: [
            ...(first
              ? [
                  op.intent.action === "forceRestart" ? "restore" : "submitted",
                  target?.id ?? null,
                  target?.deviceId ?? null,
                  s.now,
                ]
              : []),
            op.id,
            s.id,
            s.epoch,
            from,
            s.now,
            s.id,
            s.now,
            s.material,
            s.id,
            s.enrollment,
            s.now,
            demand?.targets ?? "{}",
          ],
          expectChanges: 1,
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        return false;
      throw error;
    }
  }
  private invalidateBoot(
    machineId: string,
    now: number,
  ): import("../protocol.js").Statement {
    return {
      kind: "run",
      sql: `UPDATE host_enrollments SET device_cut_at_ms=max(?,coalesce(device_last_seen_at_ms,?)),device_cut_boot_id=device_boot_id WHERE machine_id=?`,
      params: [now, now, machineId],
    };
  }
  // This must commit before switching AC back on. A lost ON response can then
  // be resolved by reading the original relay, without ever repeating the cut.
  async recordCut(op: EnergyOperation, now: number): Promise<void> {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE operations SET result_json=json_set(result_json,'$.stage','cut','$.cutAtMs',?),updated_at_ms=?,version=version+1
        WHERE id=? AND machine_id=? AND state IN ('running','unknown')`,
        params: [now, now, op.id, op.machineId],
        expectChanges: 1,
      },
      this.invalidateBoot(op.machineId, now),
    ]);
  }
  async receipt(
    op: EnergyOperation,
    now: number,
    accepted: boolean,
  ): Promise<void> {
    const wake = op.intent.action === "wake";
    const deadline = op.intent.vmEngineOperationId
      ? now + vmSetupRebootObservationMs
      : op.deadline;
    const statements: import("../protocol.js").Statement[] = [
      {
        kind: "run",
        sql: `UPDATE operations SET state='unknown',result_json=json_set(result_json,'$.accepted',?),deadline_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND state='running'`,
        params: [Number(accepted), deadline, now, op.id],
        expectChanges: 1,
      },
    ];
    if (op.intent.action !== "restorePower")
      statements.push({
        kind: "run",
        sql: `UPDATE machines SET power_lifecycle=?,power_cycle_id=?,power_transition_id=?,power_transition_deadline_ms=?,
     shutdown_accepted_at_ms=?,wake_not_before_ms=?,energy_idle_since_ms=NULL,version=version+1 WHERE id=?`,
        params: [
          wake ? "waking" : "shutdown_requested",
          op.id,
          op.id,
          deadline,
          accepted ? now : null,
          accepted ? now : null,
          op.machineId,
        ],
        expectChanges: 1,
      });
    await this.db.batchTransaction(statements);
  }
  async finish(
    op: EnergyOperation,
    state: "failed" | "succeeded" | "cancelled",
    now: number,
    observation?: "online" | "off" | "expected" | "unknown",
  ): Promise<void> {
    const statements: import("../protocol.js").Statement[] = [
      {
        kind: "run",
        sql: `UPDATE operations SET state=?,version=version+1,updated_at_ms=?,
    result_json=json_set(result_json,'$.stage',?) WHERE id=? AND state=?`,
        params: [state, now, observation ?? state, op.id, op.state],
        expectChanges: 1,
      },
    ];
    if (observation === "off")
      statements.push(this.invalidateBoot(op.machineId, now));
    if (observation) {
      const phase =
        observation === "off"
          ? "off_confirmed"
          : observation === "expected"
            ? "off_expected"
            : observation === "online"
              ? "idle"
              : "unknown";
      const stop = observation === "off" || observation === "expected";
      const reason = stop
        ? op.intent.origin === "manual"
          ? "manual"
          : "energy"
        : null;
      statements.push({
        kind: "run",
        sql: `UPDATE machines SET power_lifecycle=?,power_stop_reason=?,observed_power=?,energy_idle_since_ms=NULL,
    power_cycle_id=?,power_transition_id=?,power_transition_deadline_ms=?,shutdown_accepted_at_ms=?,wake_not_before_ms=?,version=version+1 WHERE id=?`,
        params: [
          phase,
          reason,
          observation === "off"
            ? "off"
            : observation === "online"
              ? "on"
              : "unknown",
          stop ? op.id : null,
          stop ? op.id : null,
          stop ? op.deadline : null,
          stop ? now : null,
          stop ? now : null,
          op.machineId,
        ],
        expectChanges: 1,
      });
    }
    await this.db.batchTransaction(statements);
  }
  async recordMeter(
    machineId: string,
    bindingId: string,
    now: number,
    watts: number | null,
  ): Promise<void> {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT OR IGNORE INTO power_samples(machine_id,device_id,at_ms,watts,binding_id)
 SELECT b.machine_id,p.device_id,?,?,b.binding_id FROM machine_plug_bindings b JOIN smart_plugs p USING(peripheral_id) WHERE b.machine_id=? AND b.binding_id=?`,
        params: [now, watts, machineId, bindingId],
      },
      {
        kind: "run",
        sql: "DELETE FROM power_samples WHERE at_ms<?",
        params: [now - 7 * 86400000],
      },
    ]);
  }
  async samples(
    id: string,
    since: number,
  ): Promise<{ atMs: number; watts: number | null }[]> {
    const rows = await this.db.all<{ at_ms: bigint; watts: number | null }>(
      `SELECT at_ms,watts FROM power_samples p JOIN machine_plug_bindings b ON b.machine_id=p.machine_id AND b.binding_id=p.binding_id WHERE p.machine_id=? AND at_ms>=? ORDER BY at_ms`,
      [id, since],
    );
    return rows.map((r) => ({ atMs: Number(r.at_ms), watts: r.watts }));
  }
  async getPlug(peripheralId: string): Promise<PlugRecord> {
    return this.plugs.get(peripheralId);
  }
  async releaseRetiredPlug(machineId: string): Promise<void> {
    await this.plugs.releaseRetired(machineId);
  }
}
