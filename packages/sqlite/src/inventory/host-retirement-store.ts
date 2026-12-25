import { recoveredDockerBindingsSql } from "../execution/recovered-docker.js";
import { recoveredVmBindingsSql } from "../execution/recovered-vm.js";
import { createHash, randomUUID } from "node:crypto";
import { StorageError } from "../index.js";
import type { Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { SQLiteTicketTerminationStore } from "../tickets/termination-store.js";
import {
  HostCleanupTargetSchema,
  type HostCleanupTarget,
  type HostRetirement,
  type HostRetirementMode,
} from "@hitchlet/contracts/admin";
import type {
  HostRetirementStartInput,
  HostRetirementStore,
} from "@hitchlet/inventory";

const pending = "a.machine_id=m.id AND a.cleanup_status<>'complete'";
const view = `SELECT m.id,m.name,r.mode,r.retired_at_ms,(e.device_credential_hash IS NOT NULL) AS device_service, (e.attachment_json IS NOT NULL) AS remote_ssh,
 (SELECT count(*) FROM allocations a WHERE ${pending}) AS pending,
 (SELECT json_group_array(a.ticket_id) FROM allocations a WHERE ${pending} AND a.ticket_id IS NOT NULL) AS tickets
 FROM machines m JOIN host_enrollments e ON e.machine_id=m.id
 LEFT JOIN host_retirements r ON r.machine_id=m.id`;

interface RetirementRow {
  id: string;
  name: string;
  mode: HostRetirementMode | null;
  retired_at_ms: bigint | null;
  device_service: bigint;
  remote_ssh: bigint;
  pending: bigint;
  tickets: string;
}

function project(row: RetirementRow): HostRetirement {
  return {
    machineId: row.id,
    ...(row.device_service === 1n ? { deviceService: true } : {}),
    ...(row.remote_ssh === 1n ? { remoteSsh: true } : {}),
    name: row.name,
    mode: row.mode,
    state:
      row.retired_at_ms !== null
        ? "retired"
        : row.mode
          ? "draining"
          : "registered",
    pendingAllocations: Number(row.pending),
    affectedTickets: JSON.parse(row.tickets) as string[],
  };
}

export class SQLiteHostRetirementStore implements HostRetirementStore {
  constructor(private readonly db: Storage) {}

  async list(): Promise<HostRetirement[]> {
    return (
      await this.db.all<RetirementRow>(view + " ORDER BY m.name,m.id")
    ).map(project);
  }

  async read(machineId: string): Promise<HostRetirement | undefined> {
    const result = await this.db.get<RetirementRow>(view + " WHERE m.id=?", [
      machineId,
    ]);
    return result && project(result);
  }

  async credentials(enrollmentId: string): Promise<readonly string[]> {
    return (
      await this.db.all<{ ref: string }>(
        `SELECT DISTINCT r.secret_version_ref AS ref
      FROM provider_connection_revisions r
      WHERE r.provider_endpoint_id=? AND r.secret_version_ref IS NOT NULL
      AND json_extract(r.config_json,'$.transport')='ssh'
      AND NOT EXISTS(SELECT 1 FROM provider_connection_revisions other
        WHERE other.secret_version_ref=r.secret_version_ref AND other.provider_endpoint_id IS NOT r.provider_endpoint_id)`,
        [enrollmentId],
      )
    ).map(({ ref }) => ref);
  }

  async start(input: HostRetirementStartInput): Promise<void> {
    const { machineId, mode, now } = input;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO host_retirements(machine_id,enrollment_id,host_identity,mode,public_keys_json,secret_refs_json,requested_at_ms)
          SELECT machine_id,id,host_identity,?,?,?,? FROM host_enrollments WHERE machine_id=? AND host_identity IS NOT NULL
          ON CONFLICT(machine_id) DO UPDATE SET mode='force'
          WHERE excluded.mode='force' AND host_retirements.retired_at_ms IS NULL AND host_retirements.mode='normal'`,
        params: [
          mode,
          JSON.stringify(input.publicKeys),
          JSON.stringify(input.secretRefs),
          now,
          machineId,
        ],
      },
      {
        kind: "run",
        sql: `UPDATE machines SET admission='draining',version=version+1,updated_at_ms=? WHERE id=? AND admission<>'draining'
          AND EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=machines.id AND r.retired_at_ms IS NULL)`,
        params: [now, machineId],
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET admission='draining',version=version+1,updated_at_ms=? WHERE machine_id=? AND admission='enabled' AND EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=nodes.machine_id AND r.retired_at_ms IS NULL)",
        params: [now, machineId],
      },
      {
        kind: "run",
        sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json)
          SELECT 'consumer',?,'host.retirement','machine',?,?,?,json_object('mode',mode)
            FROM host_retirements WHERE machine_id=? AND retired_at_ms IS NULL AND mode=?`,
        params: [input.actor, machineId, input.requestId, now, machineId, mode],
      },
    ]);
  }

  async pending(): Promise<readonly string[]> {
    return (
      await this.db.all<{ machine_id: string }>(
        "SELECT machine_id FROM host_retirements WHERE retired_at_ms IS NULL OR credentials_removed_at_ms IS NULL",
      )
    ).map(({ machine_id }) => machine_id);
  }

  /** Resumes the original cleanup after a verified native Engine is attached again. */
  async resumeRecoveredNativeCleanup(now: number): Promise<void> {
    const candidates = `
      FROM recovered
      JOIN allocations a ON a.machine_id=recovered.machine_id AND a.runtime_identity_id=recovered.runtime_identity_id
      JOIN operations provision ON provision.allocation_id=a.id AND provision.generation=a.generation
        AND provision.kind='allocation.provision'
        AND json_extract(provision.intent_json,'$.executionMode')=recovered.execution_mode
      WHERE a.desired_state='absent' AND a.cleanup_status<>'complete'`;
    const dedupKey = "a.id||':cleanup:'||a.generation||':'||a.control_version";
    const recovered = `WITH recovered AS (
      SELECT DISTINCT machine_id,runtime_identity_id,'docker' AS execution_mode FROM (${recoveredDockerBindingsSql})
      UNION ALL
      ${recoveredVmBindingsSql}
    )`;
    const allocations = await this.db.all<{ id: string }>(
      `${recovered}
       SELECT a.id ${candidates}
       AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key=${dedupKey})
       LIMIT 32`,
    );
    for (const { id } of allocations) {
      const reason = "resource_lost";
      const requestHash = createHash("sha256")
        .update(`${id}:${reason}`)
        .digest("hex");
      // Resolve the replacement again in the insertion, in case it changed
      // after the read. The cleanup operation still binds the original revision.
      await this.db.run(
        `${recovered}
         INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,
           generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,
           next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
         SELECT ?,a.id,a.runtime_identity_id,provision.connection_revision_id,a.image_artifact_id,
           a.generation,a.control_version,(SELECT controller_epoch FROM installations WHERE singleton=1),
           'allocation.cleanup','cleanup',${dedupKey},'planned',?,
           json_object('reason',?,'purpose',a.purpose,'executionMode',recovered.execution_mode),
           ?,?+CASE WHEN recovered.execution_mode='docker' THEN 30000 ELSE 240000 END,?,?
         ${candidates} AND a.id=?
         ON CONFLICT(dedup_key) DO NOTHING`,
        [randomUUID(), requestHash, reason, now, now, now, now, id],
      );
    }
  }

  async cancelUndelivered(machineId: string, now: number): Promise<void> {
    const neverSent =
      "o.kind='allocation.provision' AND o.state='planned' AND o.attempt_count=0";
    const candidates = await this.db.all<{
      id: string;
      consumer_id: string;
      version: bigint;
      generation: bigint;
      phase: "reserved" | "provisioning";
    }>(
      `SELECT t.id,t.consumer_id,t.version,t.phase,a.generation
      FROM allocations a JOIN tickets t ON t.id=a.ticket_id JOIN operations o ON o.allocation_id=a.id
      WHERE a.machine_id=? AND t.phase IN ('reserved','provisioning') AND ${neverSent}`,
      [machineId],
    );
    const termination = new SQLiteTicketTerminationStore(this.db);
    for (const ticket of candidates) {
      try {
        await this.db.batchTransaction([
          {
            kind: "run",
            sql: `UPDATE allocations SET version=version WHERE ticket_id=? AND EXISTS(
              SELECT 1 FROM operations o WHERE o.allocation_id=allocations.id AND ${neverSent})`,
            params: [ticket.id],
            expectChanges: 1,
          },
          ...termination.allocatedTerminationStatements({
            ticketId: ticket.id,
            consumerId: ticket.consumer_id,
            version: Number(ticket.version),
            phase: ticket.phase,
            reason: "admin_revoke",
            generation: Number(ticket.generation),
            operationId: randomUUID(),
            now,
          }),
        ]);
      } catch (error: unknown) {
        if (
          !(
            error instanceof StorageError && error.code === "STORAGE_CAS_FAILED"
          )
        )
          throw error;
      }
    }
  }

  async archive(machineId: string, now: number): Promise<void> {
    const archived =
      "EXISTS(SELECT 1 FROM host_retirements r JOIN host_enrollments e ON e.id=r.enrollment_id WHERE r.machine_id=? AND r.retired_at_ms=? AND e.host_identity IS NOT NULL)";
    const forced = archived.replace(
      "r.retired_at_ms=?",
      "r.retired_at_ms=? AND r.mode='force'",
    );
    const incomplete =
      "SELECT id FROM allocations WHERE machine_id=? AND cleanup_status<>'complete'";
    const tickets =
      "SELECT ticket_id FROM allocations WHERE machine_id=? AND cleanup_status<>'complete'";
    const effect = (sql: string, params: Statement["params"]): Statement => ({
      kind: "run",
      sql,
      ...(params ? { params } : {}),
    });
    await this.db.batchTransaction([
      effect(
        `UPDATE host_retirements SET retired_at_ms=? WHERE machine_id=? AND retired_at_ms IS NULL
        AND (mode='force' OR NOT EXISTS(SELECT 1 FROM allocations WHERE machine_id=? AND cleanup_status<>'complete'))`,
        [now, machineId, machineId],
      ),
      effect(
        `INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json)
          SELECT 'ticket',id,version+1,'ticket.terminated',consumer_id,?,json_object('reason','resource_lost')
          FROM tickets WHERE phase IN ('reserved','provisioning','ready') AND id IN (${tickets}) AND ${forced}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE tickets SET phase='releasing',terminal_reason=COALESCE(terminal_reason,'resource_lost'),cleanup_status='blocked',
        termination_requested_at_ms=COALESCE(termination_requested_at_ms,?),version=version+1,updated_at_ms=?
        WHERE phase IN ('reserved','provisioning','ready','releasing') AND id IN (${tickets}) AND ${forced}`,
        [now, now, machineId, machineId, now],
      ),
      effect(
        `UPDATE image_validations SET state='releasing',test_outcome='failed',cleanup_status='blocked',
          checks_json=json_set(checks_json,'$.scheduler','releasing','$.terminationReason','resource_lost'),
          version=version+1,updated_at_ms=?
        WHERE state IN ('queued','running') AND id IN (
          SELECT a.image_validation_id FROM allocations a JOIN nodes n ON n.id=a.node_id
          WHERE a.machine_id=? AND a.cleanup_status<>'complete' AND n.backend_kind IN ('docker','tart','hyperv')
        ) AND ${forced}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE leases SET state='revoked',revoked_at_ms=?,version=version+1,updated_at_ms=?
        WHERE state<>'revoked' AND allocation_id IN (${incomplete}) AND ${forced}`,
        [now, now, machineId, machineId, now],
      ),
      effect(
        `UPDATE lease_renewals SET state='cancelled',rejection_json=json_object('code','host_retired'),version=version+1,updated_at_ms=?
        WHERE state='pending' AND lease_id IN (SELECT id FROM leases WHERE allocation_id IN (${incomplete})) AND ${forced}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE allocations SET desired_state='absent',cleanup_status='blocked',control_version=control_version+1,version=version+1,updated_at_ms=?
        WHERE machine_id=? AND cleanup_status<>'complete' AND ${forced}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE capacity_claims SET state='quarantined',version=version+1,updated_at_ms=?
        WHERE state IN ('reserved','committed') AND allocation_id IN (${incomplete}) AND ${forced}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE operations SET state='cancelled',owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
        WHERE state IN ('planned','running','unknown','failed') AND
          (machine_id=? OR node_id IN (SELECT id FROM nodes WHERE machine_id=?) OR allocation_id IN (${incomplete}))
          AND ${archived}`,
        [now, machineId, machineId, machineId, machineId, now],
      ),
      effect(
        `UPDATE provider_connections SET enabled=0,updated_at_ms=? WHERE id IN
        (SELECT provider_connection_id FROM nodes WHERE machine_id=?
          UNION
          SELECT c.id FROM provider_connections c
          JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.verified_runtime_identity_id=c.runtime_identity_id
          JOIN host_enrollments e ON e.id=r.provider_endpoint_id AND r.endpoint_ref='device://'||e.id
          JOIN operations setup ON setup.machine_id=e.machine_id AND setup.kind='host_vm_engine_setup'
          WHERE e.machine_id=? AND c.backend_kind IN ('tart','hyperv')
            AND json_extract(setup.intent_json,'$.enrollmentId')=e.id
            AND json_extract(setup.intent_json,'$.managedRuntimeId')=c.runtime_identity_id
            AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.provider_connection_id=c.id))
        AND NOT EXISTS(SELECT 1 FROM nodes other WHERE other.provider_connection_id=provider_connections.id AND other.machine_id<>?
          AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=other.machine_id AND r.retired_at_ms IS NOT NULL))
        AND enabled=1 AND ${archived}`,
        [now, machineId, machineId, machineId, machineId, now],
      ),
      effect(
        `UPDATE agents SET status='disabled',credential_hash=lower(hex(randomblob(32))),enrollment_hash=NULL,
        enrollment_expires_at_ms=NULL,current_boot_id=NULL,session_epoch=session_epoch+1 WHERE machine_id=? AND status='active' AND ${archived}`,
        [machineId, machineId, now],
      ),
      effect(
        `UPDATE nodes SET admission='disabled',version=version+1,updated_at_ms=? WHERE machine_id=? AND admission<>'disabled' AND ${archived}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE machines SET admission='disabled',machine_epoch=machine_epoch+1,version=version+1,updated_at_ms=? WHERE id=? AND ${archived}`,
        [now, machineId, machineId, now],
      ),
      effect(
        `UPDATE host_enrollments SET host_identity=NULL WHERE machine_id=? AND ${archived}`,
        [machineId, machineId, now],
      ),
    ]);
  }

  async retiredCredentials(
    machineId: string,
  ): Promise<readonly string[] | undefined> {
    const row = await this.db.get<{ secret_refs_json: string }>(
      "SELECT secret_refs_json FROM host_retirements WHERE machine_id=? AND retired_at_ms IS NOT NULL AND credentials_removed_at_ms IS NULL",
      [machineId],
    );
    return row && (JSON.parse(row.secret_refs_json) as string[]);
  }

  async credentialsRemoved(machineId: string, now: number): Promise<void> {
    await this.db.run(
      "UPDATE host_retirements SET credentials_removed_at_ms=? WHERE machine_id=? AND retired_at_ms IS NOT NULL",
      [now, machineId],
    );
  }

  async cleanupTarget(
    machineId: string,
  ): Promise<HostCleanupTarget | undefined> {
    const row = await this.db.get<{ target: string }>(
      `SELECT json_object(
        'identity',r.host_identity,'publicKeys',json(r.public_keys_json),'account',json_extract(e.attachment_json,'$.account')) AS target
      FROM host_retirements r JOIN host_enrollments e ON e.id=r.enrollment_id WHERE r.machine_id=? AND r.retired_at_ms IS NOT NULL`,
      [machineId],
    );
    return row && HostCleanupTargetSchema.parse(JSON.parse(row.target));
  }

  async cleanupHistory(
    identity: string,
  ): Promise<readonly HostCleanupTarget[]> {
    const rows = await this.db.all<{ target: string }>(
      `SELECT json_object('identity',r.host_identity,'publicKeys',json(r.public_keys_json),
          'account',json_extract(e.attachment_json,'$.account')) AS target,r.retired_at_ms AS archivedAt
        FROM host_retirements r JOIN host_enrollments e ON e.id=r.enrollment_id
        WHERE r.host_identity=? AND r.retired_at_ms IS NOT NULL
        ORDER BY archivedAt DESC`,
      [identity],
    );
    return rows.map(({ target }) =>
      HostCleanupTargetSchema.parse(JSON.parse(target)),
    );
  }
}
