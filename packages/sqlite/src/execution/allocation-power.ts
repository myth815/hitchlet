import { randomUUID } from "node:crypto";
import { vmAllocationIdentitySchema } from "@hitchlet/contracts/internal";
import {
  InstancePowerActionSchema,
  type InstancePowerAction,
} from "@hitchlet/contracts/admin";
import {
  ApplicationError,
  notFound,
} from "@hitchlet/contracts/application-errors";
import type { InstancePowerState } from "@hitchlet/environments";
import type {
  AllocationPowerTarget,
  InstancePowerStore,
  PendingInstancePower,
} from "@hitchlet/power-control";
import type { DockerLeaseProfileAllocations } from "@hitchlet/runtime-client";
import { hash } from "../admin-row-values.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import type { Storage } from "../index.js";
import { devicePresence, loginProtection } from "@hitchlet/inventory";

const targetSql = `WITH RECURSIVE children(id) AS (
 SELECT ? UNION SELECT a.id FROM children c JOIN capacity_pools p ON p.parent_allocation_id=c.id
 JOIN nodes n ON n.pool_id=p.id JOIN allocations a ON a.node_id=n.id AND a.cleanup_status<>'complete'
)
SELECT a.id,a.machine_id,a.node_id,a.generation,a.control_version,a.purpose,a.runtime_identity_id,a.observed_state,
 n.backend_kind,n.config_json,pool.parent_allocation_id,r.native_id,pc.current_revision_id,
 o.id operation_id,o.connection_revision_id,i.installation_id,i.controller_epoch,res.contract_hash,
 (SELECT count(*) FROM children) affected,
 (SELECT json_group_array(json_object('mode',child.usage_mode,'seen',e.device_live_seen_at_ms,'presence',e.device_presence))
 FROM capacity_pools p JOIN machines child ON child.id=p.machine_id LEFT JOIN host_enrollments e ON e.machine_id=p.machine_id
 WHERE p.parent_allocation_id IN children AND p.machine_id<>a.machine_id) impacted,
 (SELECT json_group_array(provider_id ORDER BY rowid) FROM managed_resources mr WHERE mr.allocation_id=a.id
 AND mr.generation=a.generation AND mr.node_id=a.node_id AND mr.ownership='owned' AND mr.observed_state='present'
 AND mr.kind=CASE WHEN n.backend_kind='docker' THEN 'container' ELSE 'vm' END) native_ids
 FROM allocations a JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
 JOIN capacity_pools pool ON pool.id=n.pool_id
 JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation AND o.control_version=a.control_version
 AND o.kind='allocation.provision' AND o.state='succeeded'
 JOIN runtime_identities r ON r.id=a.runtime_identity_id AND r.backend_kind=n.backend_kind
 JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=r.id AND pc.enabled=1
 JOIN provider_connection_revisions current ON current.id=pc.current_revision_id AND current.connection_id=pc.id AND current.verified_runtime_identity_id=r.id
 JOIN provider_connection_revisions frozen ON frozen.id=o.connection_revision_id AND frozen.connection_id=pc.id AND frozen.verified_runtime_identity_id=r.id
 JOIN installations i ON i.singleton=1
 JOIN resolved_provision_contracts res ON res.id=a.resolved_provision_contract_id AND res.node_id=n.id
  WHERE a.id=? AND a.desired_state='present' AND a.cleanup_status='running' AND a.purpose<>'validation'
  AND json_extract(n.config_json,'$.executionMode')=n.backend_kind
  AND NOT EXISTS(SELECT 1 FROM host_retirements WHERE machine_id=a.machine_id AND retired_at_ms IS NOT NULL)`;
export class SQLiteAllocationPower
  implements InstancePowerStore, DockerLeaseProfileAllocations
{
  constructor(private readonly db: Storage) {}
  async target(id: string): Promise<AllocationPowerTarget> {
    const r = await this.db.get(targetSql, [id, id]);
    if (!r) throw notFound();
    const identity = vmAllocationIdentitySchema.parse({
      installationId: r.installation_id,
      runtimeIdentityId: r.runtime_identity_id,
      connectionRevisionId: r.connection_revision_id,
      allocationId: r.id,
      generation: Number(r.generation),
      operationId: r.operation_id,
      controlVersion: Number(r.control_version),
      purpose: r.purpose,
    });
    const nativeIds: unknown = JSON.parse(String(r.native_ids));
    if (
      !Array.isArray(nativeIds) ||
      !nativeIds.length ||
      !nativeIds.every((id) => typeof id === "string" && id.length) ||
      (r.backend_kind !== "docker" && nativeIds.length !== 1)
    )
      throw notFound();
    const impacted: { mode: string; seen: number | null; presence: string }[] =
      JSON.parse(String(r.impacted));
    const protection = loginProtection(
      impacted.map((h) => ({
        mode: h.mode,
        presence: devicePresence(h.seen, h.presence, Date.now()),
      })),
    );
    return {
      identity,
      engineId: String(r.native_id),
      nativeIds: nativeIds.map(String),
      contractHash: String(r.contract_hash),
      machineId: String(r.machine_id),
      nodeId: String(r.node_id),
      revisionId: String(r.current_revision_id),
      controllerEpoch: Number(r.controller_epoch),
      provider: String(r.backend_kind),
      config: String(r.config_json),
      observed: String(r.observed_state),
      affected: Number(r.affected),
      protection,
      parent:
        typeof r.parent_allocation_id === "string"
          ? r.parent_allocation_id
          : null,
    };
  }
  async revalidate(
    target: AllocationPowerTarget,
    action: InstancePowerAction,
  ): Promise<void> {
    const current = await this.target(target.identity.allocationId);
    if (
      JSON.stringify(current) !== JSON.stringify(target) ||
      (action !== "wake" && current.protection)
    )
      throw new ApplicationError("conflict");
  }
  async begin(
    t: AllocationPowerTarget,
    action: InstancePowerAction,
  ): Promise<string> {
    const id = randomUUID(),
      now = Date.now();
    const intent = JSON.stringify({
      action,
      identity: t.identity,
      nativeIds: t.nativeIds,
    });
    const result = await this.db.run(
      `INSERT OR IGNORE INTO operations(id,allocation_id,generation,control_version,runtime_identity_id,connection_revision_id,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
  SELECT ?,id,generation,control_version,runtime_identity_id,connection_revision_id,controller_epoch,'environment.power',?,?,'running',?,?,?,?,?,?
  FROM (${targetSql}) WHERE generation=? AND control_version=? AND current_revision_id=? AND native_ids=?`,
      [
        id,
        action,
        "child-power:" + id,
        hash(intent),
        intent,
        now,
        now + 180000,
        now,
        now,
        t.identity.allocationId,
        t.identity.allocationId,
        t.identity.generation,
        t.identity.controlVersion,
        t.revisionId,
        JSON.stringify(t.nativeIds),
      ],
    );
    if (!result.changes) throw new ApplicationError("conflict");
    return id;
  }
  async finish(id: string, state: InstancePowerState | null): Promise<void> {
    const now = Date.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE operations SET state=?,result_json=json_object('observed',?),updated_at_ms=?,version=version+1 WHERE id=? AND kind='environment.power' AND state IN('unknown','running')`,
        params: [
          state === "partial" ? "failed" : state ? "succeeded" : "unknown",
          state,
          now,
          id,
        ],
        expectChanges: 1,
      },
      ...(state
        ? [
            {
              kind: "run" as const,
              sql: `UPDATE allocations SET observed_state=?,version=version+1,updated_at_ms=? WHERE desired_state='present' AND cleanup_status='running' AND EXISTS(
    SELECT 1 FROM operations o WHERE o.id=? AND o.allocation_id=allocations.id AND o.generation=allocations.generation AND o.control_version=allocations.control_version)`,
              params: [state === "partial" ? "unknown" : state, now, id],
            },
          ]
        : []),
    ]);
  }
  async unresolved(): Promise<PendingInstancePower[]> {
    const rows = await this.db.all<{
      id: string;
      allocation_id: string;
      step_key: string;
      deadline_ms: bigint;
      intent_json: string;
    }>(
      `SELECT id,allocation_id,step_key,deadline_ms,intent_json FROM operations WHERE allocation_id IS NOT NULL AND kind='environment.power' AND state IN ('running','unknown')`,
    );
    return rows.map((row): PendingInstancePower => {
      if (
        typeof row.id !== "string" ||
        !row.id.length ||
        typeof row.allocation_id !== "string" ||
        !row.allocation_id.length
      )
        throw new Error("Invalid pending power operation");
      const rawDeadline: unknown = row.deadline_ms;
      const deadlineMs =
        typeof rawDeadline === "bigint" || typeof rawDeadline === "number"
          ? Number(rawDeadline)
          : Number.NaN;
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0)
        throw new Error("Invalid pending power deadline");
      let intent: unknown;
      try {
        intent = JSON.parse(row.intent_json);
      } catch {
        throw new Error("Invalid pending power intent");
      }
      if (
        typeof intent !== "object" ||
        intent === null ||
        Array.isArray(intent)
      )
        throw new Error("Invalid pending power intent");
      const stored = intent as Record<string, unknown>;
      const action = InstancePowerActionSchema.parse(stored.action);
      const identity = vmAllocationIdentitySchema.parse(stored.identity);
      const nativeIds = stored.nativeIds;
      if (
        !Array.isArray(nativeIds) ||
        !nativeIds.length ||
        !nativeIds.every(
          (nativeId): nativeId is string =>
            typeof nativeId === "string" && nativeId.length > 0,
        )
      )
        throw new Error("Invalid pending power native identities");
      return {
        id: row.id,
        allocationId: row.allocation_id,
        action,
        deadlineMs,
        identity,
        nativeIds,
      };
    });
  }
  async fail(id: string): Promise<void> {
    await this.db.run(
      `UPDATE operations SET state='failed',updated_at_ms=${sqliteCurrentTimeMs},version=version+1 WHERE id=? AND state IN('running','unknown')`,
      [id],
    );
  }
}
