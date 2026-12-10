import { createHash, randomUUID } from "node:crypto";
import {
  EngineRetirementSchema,
  type EngineRetirement,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { z } from "zod";
import type { Storage } from "../index.js";

export const engineRetirementKind = "node.engine_retire";
const target = "engine-retirement:";
const intake = z.object({
  enrollmentId: z.uuid().nullable(),
  engineId: z.string(),
  connectionId: z.uuid(),
  managed: z.boolean(),
  managedRuntime: z.boolean().optional(),
  provider: z.enum(["docker", "hyperv", "tart"]),
  installationId: z.uuid(),
});

const unreturned = `a.node_id=o.node_id AND (
  a.cleanup_status<>'complete'
  OR EXISTS(SELECT 1 FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'released')
  OR EXISTS(SELECT 1 FROM leases l WHERE l.allocation_id=a.id AND
      (l.state IN('pending','active','revoking') OR EXISTS(
        SELECT 1 FROM lease_renewals lr WHERE lr.lease_id=l.id AND lr.state='pending')))
)`;

const pendingCount = `(SELECT count(*) FROM allocations a WHERE ${unreturned})`;

/** Uses the node-owned operation to fence new reservations before native retirement. */
export class SQLiteEngineRetirementStore {
  constructor(private readonly db: Storage) {}

  async read(nodeId: string): Promise<EngineRetirement | null> {
    const row = await this.db.get<{ result: string; pending: bigint }>(
      `SELECT result_json AS result,${pendingCount} AS pending FROM operations o WHERE dedup_key=?`,
      [target + nodeId],
    );
    if (!row) return null;
    return EngineRetirementSchema.parse({
      ...JSON.parse(row.result),
      pendingAllocations: Number(row.pending),
    });
  }

  async start(
    nodeId: string,
    actor: string,
    now: number,
  ): Promise<EngineRetirement> {
    const id = randomUUID();
    const receipt: EngineRetirement = {
      id,
      nodeId,
      phase: "draining",
      pendingAllocations: 0,
      disposition: null,
    };
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO operations(id,node_id,controller_epoch,kind,step_key,dedup_key,request_hash,
          intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms)
          SELECT ?,n.id,i.controller_epoch,?,'retire-engine',?,?,json_object(
             'actor',?,'engineId',ri.native_id,'connectionId',pc.id,'enrollmentId',e.id,
              'provider',n.backend_kind,'installationId',i.installation_id,'managed',json(
               CASE WHEN r.endpoint_ref='device://'||e.id
                  AND EXISTS(SELECT 1 FROM engine_installations m WHERE m.runtime_identity_id=ri.id AND m.enrollment_id=e.id)
                  THEN 'true' ELSE 'false' END),'managedRuntime',json(
               CASE WHEN r.endpoint_ref='device://'||e.id AND n.backend_kind IN ('hyperv','tart')
                  AND EXISTS(SELECT 1 FROM operations setup WHERE setup.kind='host_vm_engine_setup'
                    AND setup.machine_id=n.machine_id AND json_extract(setup.intent_json,'$.enrollmentId')=e.id
                    AND json_extract(setup.intent_json,'$.managedRuntimeId')=ri.id)
                  THEN 'true' ELSE 'false' END)),?,?,?,?
          FROM nodes n JOIN machines m ON m.id=n.machine_id
          JOIN installations i ON i.singleton=1
          JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1 AND pc.current_revision_id IS NOT NULL
          JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
          JOIN provider_connection_revisions r ON r.id=pc.current_revision_id AND r.verified_runtime_identity_id=ri.id
          LEFT JOIN host_enrollments e ON e.id=r.provider_endpoint_id AND e.machine_id=n.machine_id
          WHERE n.id=? AND m.source='local' AND n.backend_kind IN('docker','tart','hyperv')
          AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=n.machine_id)
          AND NOT EXISTS(SELECT 1 FROM operations d WHERE d.kind='host_engine_deploy' AND d.machine_id=n.machine_id AND d.state='running')
          ON CONFLICT DO NOTHING`,
        params: [
          id,
          engineRetirementKind,
          target + nodeId,
          createHash("sha256").update(nodeId).digest("hex"),
          actor,
          JSON.stringify(receipt),
          now,
          now,
          now,
          nodeId,
        ],
      },
      {
        kind: "run",
        sql: `UPDATE nodes SET admission='draining',version=version+1,updated_at_ms=?
          WHERE id=? AND EXISTS(SELECT 1 FROM operations WHERE id=? AND node_id=nodes.id)`,
        params: [now, nodeId, id],
      },
      {
        kind: "run",
        sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,
          occurred_at_ms,safe_details_json)
          SELECT 'consumer',?,'engine.retirement','node',node_id,id,?,json_object('operationId',id)
          FROM operations WHERE id=?`,
        params: [actor, now, id],
      },
    ]);
    const result = await this.read(nodeId);
    if (!result) throw new ApplicationError("conflict");
    return result;
  }

  async due(now: number) {
    return this.db.all<{ id: string }>(
      `SELECT o.id FROM operations o JOIN installations i ON i.singleton=1
        WHERE o.kind=? AND o.next_check_at_ms<=? AND
          (o.state='planned' OR (o.state='running' AND (o.locked_until_ms<=? OR o.controller_epoch<i.controller_epoch)))
        AND (EXISTS(SELECT 1 FROM nodes n JOIN host_retirements h ON h.machine_id=n.machine_id
                     WHERE n.id=o.node_id AND h.retired_at_ms IS NOT NULL) OR ${pendingCount}=0)
        ORDER BY o.next_check_at_ms,o.id LIMIT 25`,
      [engineRetirementKind, now, now],
    );
  }

  async claim(id: string, owner: string, now: number) {
    const row = await this.db.get<{ intent: string; result: string }>(
      `UPDATE operations AS o SET state='running',owner_token=?,locked_until_ms=?,
        controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
        WHERE o.id=? AND o.kind=? AND (o.state='planned' OR (o.state='running' AND
          (o.locked_until_ms<=? OR o.controller_epoch<(SELECT controller_epoch FROM installations WHERE singleton=1))))
        AND (EXISTS(SELECT 1 FROM nodes n JOIN host_retirements h ON h.machine_id=n.machine_id
                     WHERE n.id=o.node_id AND h.retired_at_ms IS NOT NULL) OR ${pendingCount}=0)
        RETURNING intent_json AS intent,result_json AS result`,
      [owner, now + 110_000, id, engineRetirementKind, now],
    );
    if (!row) return;
    return {
      intent: intake.parse(JSON.parse(row.intent)),
      receipt: EngineRetirementSchema.parse(JSON.parse(row.result)),
    };
  }

  async archivedHost(nodeId: string) {
    return Boolean(
      await this.db.get(
        "SELECT 1 FROM nodes n JOIN host_retirements h ON h.machine_id=n.machine_id WHERE n.id=? AND h.retired_at_ms IS NOT NULL",
        [nodeId],
      ),
    );
  }

  async waiting(
    receipt: EngineRetirement,
    owner: string,
    now: number,
    phase: "waiting_for_device" | "waiting_for_restart",
  ) {
    await this.db.run(
      `UPDATE operations SET state='planned',owner_token=NULL,locked_until_ms=NULL,result_json=?,
       updated_at_ms=?,next_check_at_ms=?,version=version+1 WHERE id=? AND owner_token=?`,
      [
        JSON.stringify({ ...receipt, phase }),
        now,
        now + 5_000,
        receipt.id,
        owner,
      ],
    );
  }

  async finish(
    receipt: EngineRetirement,
    connectionId: string,
    owner: string,
    disposition: NonNullable<EngineRetirement["disposition"]>,
    now: number,
  ) {
    const finished = { ...receipt, phase: "retired", disposition };
    const fenced = `EXISTS(SELECT 1 FROM operations o WHERE id=? AND node_id=? AND state='running'
      AND owner_token=? AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1))`;
    const fence = [receipt.id, receipt.nodeId, owner];
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE nodes SET admission='disabled',observed_health='unknown',observed_at_ms=NULL,
          capabilities_json='{}',version=version+1,updated_at_ms=?
          WHERE id=? AND provider_connection_id=? AND ${fenced}`,
        params: [now, receipt.nodeId, connectionId, ...fence],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `UPDATE provider_connections SET enabled=0,version=version+1,updated_at_ms=?
          WHERE id=? AND enabled=1 AND ${fenced}`,
        params: [now, connectionId, ...fence],
      },
      {
        kind: "run",
        sql: `DELETE FROM engine_installations WHERE ? IN('removed','retained')
          AND runtime_identity_id=(SELECT runtime_identity_id FROM nodes WHERE id=?)
          AND enrollment_id=(SELECT json_extract(intent_json,'$.enrollmentId') FROM operations WHERE id=?)
          AND ${fenced}`,
        params: [disposition, receipt.nodeId, receipt.id, ...fence],
      },
      {
        kind: "run",
        sql: `UPDATE operations SET dedup_key=dedup_key||':'||id
          WHERE kind='host_engine_deploy' AND dedup_key='docker-engine:'||(SELECT machine_id FROM nodes WHERE id=?)
           AND json_extract(result_json,'$.nodeId')=? AND ${fenced}`,
        params: [receipt.nodeId, receipt.nodeId, ...fence],
      },
      {
        kind: "run",
        sql: `UPDATE operations SET result_json=json_set(result_json,'$.phase','retired','$.nodeId',NULL),version=version+1
          WHERE kind='host_vm_engine_setup' AND json_extract(result_json,'$.nodeId')=? AND ${fenced}`,
        params: [receipt.nodeId, ...fence],
      },
      {
        kind: "run",
        sql: `UPDATE operations AS o SET state='succeeded',owner_token=NULL,locked_until_ms=NULL,
          result_json=?,updated_at_ms=?,version=version+1 WHERE id=? AND owner_token=?
          AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
          AND (?='host_retired' OR ${pendingCount}=0)`,
        params: [JSON.stringify(finished), now, receipt.id, owner, disposition],
        expectChanges: 1,
      },
    ]);
  }
}
