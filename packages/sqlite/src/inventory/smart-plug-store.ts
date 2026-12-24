import { randomUUID } from "node:crypto";
import { canSelectPlug, type PlugHost } from "@hitchlet/inventory";
import {
  ApplicationError,
  notFound,
} from "@hitchlet/contracts/application-errors";
import {
  PlugListSchema,
  PlugScanSettingsSchema,
  WolInterfacesSchema,
  type PlugScanSettings,
  type PlugBinding,
} from "@hitchlet/contracts/admin";
import type { PlugRecord } from "@hitchlet/power-control";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";

const pending = `SELECT o.id FROM operations o WHERE o.machine_id=b.machine_id AND o.kind='environment.power'
 AND o.state IN ('running','unknown')
 AND (o.step_key<>'wake' OR o.state='running')
 AND json_extract(o.result_json,'$.plugBindingId')=b.binding_id`;
const select = `SELECT json_object('peripheralId',p.peripheral_id,'siteId',p.site_id,'deviceId',p.device_id,
 'name',p.name,'address',p.address,'secretRef',p.secret_ref,'fingerprint',p.fingerprint,'revision',p.revision,
 'provider',p.provider,'model',p.model,'metered',json(CASE p.metered WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE 'null' END),
 'status',p.status,'lastSeen',p.last_seen,'on',json(CASE p.is_on WHEN 1 THEN 'true' WHEN 0 THEN 'false' ELSE 'null' END),
 'watts',p.watts,'machineId',b.machine_id,'bindingId',b.binding_id,'machineName',m.name,'pendingOperationId',(${pending})) AS data
 FROM smart_plugs p LEFT JOIN machine_plug_bindings b USING(peripheral_id) LEFT JOIN machines m ON m.id=b.machine_id`;
const hostFacts = `SELECT json_object('siteId',m.site_id,'eligible',m.source='local'
 AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
 AND NOT EXISTS(SELECT 1 FROM capacity_pools c WHERE c.machine_id=m.id AND c.parent_allocation_id IS NOT NULL),
 'current',b.peripheral_id,'bindingId',b.binding_id,'pending',EXISTS(${pending})) AS data
 FROM machines m LEFT JOIN machine_plug_bindings b ON m.id=b.machine_id WHERE m.id=?`;
function conflict(): never {
  throw new ApplicationError("conflict");
}

export class SQLiteSmartPlugStore {
  constructor(private readonly db: Storage) {}
  private async commit(statements: Statement[]) {
    try {
      await this.db.batchTransaction(statements);
    } catch (error) {
      if (
        error instanceof StorageError &&
        ["STORAGE_CAS_FAILED", "STORAGE_CONSTRAINT"].includes(error.code)
      )
        conflict();
      throw error;
    }
  }
  private async host(machineId: string) {
    const row = await this.db.get<{ data: string }>(hostFacts, [machineId]);
    if (!row) throw notFound();
    const value: PlugHost & { bindingId: string | null } = JSON.parse(row.data);
    return {
      ...value,
      eligible: !!value.eligible,
      pending: !!value.pending,
      raw: row.data,
    };
  }
  async scanSettings(siteId: string): Promise<PlugScanSettings> {
    const row = await this.db.get<{ subnets_json: string }>(
      "SELECT subnets_json FROM private_cloud_scan_settings WHERE site_id=?",
      [siteId],
    );
    return PlugScanSettingsSchema.parse({
      siteId,
      subnets: row ? JSON.parse(row.subnets_json) : null,
    });
  }
  async saveScanSettings({ siteId, subnets }: PlugScanSettings) {
    if (!subnets) {
      await this.db.run(
        "DELETE FROM private_cloud_scan_settings WHERE site_id=?",
        [siteId],
      );
      return;
    }
    await this.db.run(
      `INSERT INTO private_cloud_scan_settings(site_id,subnets_json) VALUES(?,?)
     ON CONFLICT(site_id) DO UPDATE SET subnets_json=excluded.subnets_json`,
      [siteId, JSON.stringify(subnets)],
    );
  }
  async records() {
    return (
      await this.db.all<{ data: string }>(
        select + " ORDER BY p.name,p.device_id",
      )
    ).map((row): PlugRecord => JSON.parse(row.data));
  }
  async get(id: string): Promise<PlugRecord> {
    const r = await this.db.get<{ data: string }>(
      select + " WHERE p.peripheral_id=?",
      [id],
    );
    if (!r) throw notFound();
    return JSON.parse(r.data);
  }
  async list(machineId?: string) {
    const [rows, host, sites] = await Promise.all([
      this.records(),
      machineId ? this.host(machineId) : undefined,
      this.db.all<{ site: string }>(
        "SELECT 'local' site UNION SELECT site_id FROM machines WHERE source='local' UNION SELECT site_id FROM smart_plugs UNION SELECT site_id FROM private_cloud_scan_settings",
      ),
    ]);
    return PlugListSchema.omit({ providers: true }).parse({
      sites: sites.map((r) => r.site),
      bindingId: host?.bindingId ?? null,
      canChange: host ? canSelectPlug(host, null) : false,
      plugs: rows.map(({ secretRef, fingerprint, revision, ...p }) => ({
        ...p,
        credential: !!secretRef,
        selectable: host ? canSelectPlug(host, p) : false,
      })),
    });
  }
  async bind(machineId: string, input: PlugBinding) {
    const [host, p] = await Promise.all([
      this.host(machineId),
      input.peripheralId ? this.get(input.peripheralId) : null,
    ]);
    if (host.current === input.peripheralId) return;
    if (host.bindingId !== input.expectedBindingId || !canSelectPlug(host, p))
      conflict();
    const steps: Statement[] = [
      {
        kind: "run",
        sql: `UPDATE machines SET version=version WHERE id=? AND (${hostFacts})=?`,
        params: [machineId, machineId, host.raw],
        expectChanges: 1,
      },
    ];
    if (host.bindingId)
      steps.push({
        kind: "run",
        sql: "DELETE FROM machine_plug_bindings WHERE binding_id=?",
        params: [host.bindingId],
        expectChanges: 1,
      });
    if (p)
      steps.push({
        kind: "run",
        sql: "INSERT INTO machine_plug_bindings(binding_id,machine_id,peripheral_id) VALUES(?,?,?)",
        params: [randomUUID(), machineId, p.peripheralId],
        expectChanges: 1,
      });
    await this.commit(steps);
  }
  async releaseRetired(machineId: string) {
    await this.db.run(
      `DELETE FROM machine_plug_bindings AS b WHERE b.machine_id=?
 AND EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=b.machine_id AND r.retired_at_ms IS NOT NULL)
 AND NOT EXISTS(${pending})`,
      [machineId],
    );
  }
  private cleanup(ref: string): Statement {
    return {
      kind: "run",
      sql: "INSERT OR IGNORE INTO plug_secret_cleanup VALUES(?)",
      params: [ref],
    };
  }
  async reserveSecret(ref: string) {
    await this.commit([this.cleanup(ref)]);
  }
  async unused() {
    return this.db.all<{ ref: string }>(
      `SELECT secret_ref AS ref FROM plug_secret_cleanup c WHERE NOT EXISTS(SELECT 1 FROM smart_plugs p WHERE p.secret_ref=c.secret_ref)`,
    );
  }
  async cleaned(ref: string) {
    await this.db.run("DELETE FROM plug_secret_cleanup WHERE secret_ref=?", [
      ref,
    ]);
  }
  async rename(p: PlugRecord, name: string) {
    await this.commit([
      {
        kind: "run",
        sql: "UPDATE smart_plugs SET name=?,revision=revision+1 WHERE peripheral_id=? AND revision=?",
        params: [name, p.peripheralId, p.revision],
        expectChanges: 1,
      },
    ]);
  }
  async save(p: PlugRecord, previous: PlugRecord | undefined, now: number) {
    const steps: Statement[] = [];
    if (previous?.secretRef && previous.secretRef !== p.secretRef)
      steps.push(this.cleanup(previous.secretRef));
    if (p.secretRef && p.secretRef !== previous?.secretRef)
      steps.push({
        kind: "run",
        sql: "DELETE FROM plug_secret_cleanup WHERE secret_ref=?",
        params: [p.secretRef],
      });
    const values = [
      p.name,
      p.address,
      p.secretRef,
      p.fingerprint,
      p.model,
      p.metered === null ? null : Number(p.metered),
      p.status,
      p.lastSeen,
      p.on === null ? null : Number(p.on),
      p.watts,
      now,
      p.peripheralId,
    ];
    steps.push(
      previous
        ? {
            kind: "run",
            sql: `UPDATE smart_plugs SET name=?,address=?,secret_ref=?,fingerprint=?,model=?,metered=?,status=?,last_seen=?,is_on=?,watts=?,checked_at=?,revision=revision+1
 WHERE peripheral_id=? AND revision=? AND checked_at<=? AND (SELECT binding_id FROM machine_plug_bindings WHERE peripheral_id=?) IS ?`,
            params: [
              ...values,
              previous.revision,
              now,
              p.peripheralId,
              p.bindingId,
            ],
            expectChanges: 1,
          }
        : {
            kind: "run",
            sql: `INSERT INTO smart_plugs(name,address,secret_ref,fingerprint,model,metered,status,last_seen,is_on,watts,checked_at,peripheral_id,site_id,provider,device_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            params: [...values, p.siteId, p.provider, p.deviceId],
            expectChanges: 1,
          },
    );
    await this.commit(steps);
  }
  async observe(p: PlugRecord, now: number) {
    await this.db.run(
      `UPDATE smart_plugs SET address=?,fingerprint=?,model=?,metered=?,status=?,last_seen=?,is_on=?,watts=?,checked_at=?
 WHERE peripheral_id=? AND revision=? AND checked_at<=? AND (SELECT binding_id FROM machine_plug_bindings WHERE peripheral_id=?) IS ?`,
      [
        p.address,
        p.fingerprint,
        p.model,
        p.metered === null ? null : Number(p.metered),
        p.status,
        p.lastSeen,
        p.on === null ? null : Number(p.on),
        p.watts,
        now,
        p.peripheralId,
        p.revision,
        now,
        p.peripheralId,
        p.bindingId,
      ],
    );
  }
  async remove(p: PlugRecord, expected: string | null) {
    if (p.bindingId !== expected || p.pendingOperationId) conflict();
    const steps: Statement[] = [];
    if (p.bindingId)
      steps.push({
        kind: "run",
        sql: `DELETE FROM machine_plug_bindings AS b WHERE binding_id=? AND peripheral_id=? AND NOT EXISTS(${pending})`,
        params: [p.bindingId, p.peripheralId],
        expectChanges: 1,
      });
    steps.push({
      kind: "run",
      sql: "DELETE FROM smart_plugs WHERE peripheral_id=? AND revision=?",
      params: [p.peripheralId, p.revision],
      expectChanges: 1,
    });
    if (p.secretRef) steps.push(this.cleanup(p.secretRef));
    await this.commit(steps);
  }
  async peers(site: string, exclude: string | null) {
    const rows = await this.db.all<{
      id: string;
      name: string;
      interfaces: string;
      seen: bigint;
    }>(
      `WITH RECURSIVE affected(id) AS (SELECT ? UNION
 SELECT pool.machine_id FROM affected parent JOIN allocations a ON a.machine_id=parent.id
 JOIN capacity_pools pool ON pool.parent_allocation_id=a.id WHERE a.cleanup_status<>'complete')
 SELECT e.id,m.name,json_extract(e.snapshot_json,'$.wolInterfaces') interfaces,e.device_live_seen_at_ms seen
 FROM machines m JOIN host_enrollments e ON m.id=e.machine_id WHERE m.site_id=? AND e.device_credential_hash IS NOT NULL
 AND e.device_live_seen_at_ms IS NOT NULL AND json_array_length(e.snapshot_json,'$.wolInterfaces')>0
 AND NOT EXISTS(SELECT 1 FROM affected a WHERE a.id=m.id)
 AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)`,
      [exclude, site],
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      seenAtMs: Number(row.seen),
      interfaces: WolInterfacesSchema.parse(JSON.parse(row.interfaces)),
    }));
  }
}
