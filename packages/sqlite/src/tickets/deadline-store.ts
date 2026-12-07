import type { Storage } from "../index.js";
import type {
  TicketDeadline,
  TicketDeadlineStore,
  TicketTermination,
} from "@hitchlet/tickets";

type Row = Record<string, string | number | bigint | null>;

/** Reads due Ticket deadlines and writes the original termination and cleanup intent. */
export class SQLiteTicketDeadlineStore implements TicketDeadlineStore {
  constructor(private readonly db: Storage) {}

  async expiredTickets(now: number): Promise<readonly TicketDeadline[]> {
    const rows: Row[] = await this.db.all<Row>(
      "SELECT t.id,t.phase,t.version,t.queue_deadline_ms,t.provision_deadline_ms,l.state AS lease_state,l.claim_by_ms,l.claimed_at_ms,l.expires_at_ms FROM tickets t LEFT JOIN leases l ON l.ticket_id=t.id WHERE (t.phase='queued' AND t.queue_deadline_ms<=?) OR (t.phase IN ('reserved','provisioning') AND t.provision_deadline_ms<=?) OR (t.phase='ready' AND ((l.claimed_at_ms IS NULL AND l.claim_by_ms<=?) OR l.expires_at_ms<=?)) ORDER BY t.id LIMIT 100",
      [now, now, now, now],
    );
    const deadlines: TicketDeadline[] = [];
    for (const row of rows) {
      if (
        typeof row.id !== "string" ||
        (row.phase !== "queued" &&
          row.phase !== "reserved" &&
          row.phase !== "provisioning" &&
          row.phase !== "ready")
      ) {
        continue;
      }
      deadlines.push({
        id: row.id,
        phase: row.phase,
        version: Number(row.version),
        claimedAtMs:
          row.claimed_at_ms === null ? null : Number(row.claimed_at_ms),
      });
    }
    return deadlines;
  }

  async releaseExpiredQueued(
    id: string,
    version: number,
    now: number,
    reason: string,
  ): Promise<void> {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE tickets SET phase='released',terminal_reason=?,cleanup_status='not_needed',released_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND phase='queued' AND version=? AND queue_deadline_ms<=?",
        params: [reason, now, now, id, version, now],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.released',?,? FROM tickets WHERE id=? AND phase='released'",
        params: [now, JSON.stringify({ reason }), id],
      },
    ]);
  }

  async terminateExpired(input: TicketTermination): Promise<void> {
    const { id, phase, version, reason, cleanupId, requestHash, now } = input;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE tickets SET phase='releasing',terminal_reason=?,cleanup_status='pending',termination_requested_at_ms=?,version=version+1,updated_at_ms=?
          WHERE id=? AND phase=? AND version=?
            AND (? IS NULL OR EXISTS(SELECT 1 FROM installations WHERE singleton=1 AND controller_epoch=?))
            AND (? IS NULL OR EXISTS(SELECT 1 FROM allocations a WHERE a.ticket_id=tickets.id AND a.desired_state='present' AND a.control_version=?))
            AND (? IS NULL OR EXISTS(SELECT 1 FROM operations o WHERE o.id=? AND o.owner_token=? AND o.version=? AND o.state='succeeded' AND o.controller_epoch=?))
            AND (? IS NULL OR CASE WHEN phase='ready' THEN EXISTS(
              SELECT 1 FROM leases l WHERE l.ticket_id=tickets.id AND (l.claimed_at_ms IS NOT NULL)=?
                AND ((l.claimed_at_ms IS NULL AND l.claim_by_ms<=?) OR l.expires_at_ms<=?)
            ) ELSE provision_deadline_ms<=? END)`,
        params: [
          reason,
          now,
          now,
          id,
          phase,
          version,
          input.expectedEpoch ?? null,
          input.expectedEpoch ?? null,
          input.expectedControlVersion ?? null,
          input.expectedControlVersion ?? null,
          input.auditOperationId ?? null,
          input.auditOperationId ?? null,
          input.auditToken ?? null,
          input.auditOperationVersion ?? null,
          input.expectedEpoch ?? null,
          input.verifyDueDeadline === true ? 1 : null,
          input.expectedFirstUse === undefined
            ? null
            : Number(input.expectedFirstUse),
          now,
          now,
          now,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET desired_state='absent',control_version=control_version+1,version=version+1,updated_at_ms=? WHERE ticket_id=? AND desired_state<>'absent' AND (? IS NULL OR control_version=?)",
        params: [
          now,
          id,
          input.expectedControlVersion ?? null,
          input.expectedControlVersion ?? null,
        ],
        expectChanges: 1,
      },
      ...(input.auditOperationId
        ? [
            {
              kind: "run" as const,
              sql: "UPDATE operations SET owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=? WHERE id=? AND owner_token=? AND version=? AND state='succeeded' AND controller_epoch=? AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)",
              params: [
                now,
                input.auditOperationId,
                input.auditToken ?? null,
                input.auditOperationVersion ?? null,
                input.expectedEpoch ?? null,
              ],
              expectChanges: 1,
            },
          ]
        : []),
      {
        kind: "run",
        sql: "UPDATE leases SET state='revoking',version=version+1,updated_at_ms=? WHERE ticket_id=? AND state IN ('pending','active')",
        params: [now, id],
      },
      {
        kind: "run",
        sql: "UPDATE lease_renewals SET state='cancelled',rejection_json=json_object('code','termination_requested'),version=version+1,updated_at_ms=? WHERE lease_id IN (SELECT id FROM leases WHERE ticket_id=?) AND state='pending'",
        params: [now, id],
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='cancelled',version=version+1,updated_at_ms=? WHERE id IN (SELECT operation_id FROM lease_renewals WHERE lease_id IN (SELECT id FROM leases WHERE ticket_id=?) AND state='cancelled') AND kind='lease.renew' AND state='planned'",
        params: [now, id],
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='cancelled',version=version+1,owner_token=NULL,locked_until_ms=NULL,updated_at_ms=? WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.provision' AND state='planned'",
        params: [now, id],
      },
      {
        kind: "run",
        sql: "INSERT INTO operations(id,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) SELECT ?,o.installation_id,a.id,a.runtime_identity_id,o.connection_revision_id,a.image_artifact_id,a.generation,a.control_version,o.controller_epoch,'allocation.cleanup','cleanup',a.id||':cleanup:'||a.generation||':'||a.control_version,'planned',?,json_object('reason',?,'purpose','tenant','executionMode',json_extract(o.intent_json,'$.executionMode')),?,?,?,? FROM allocations a JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE a.ticket_id=?",
        params: [
          cleanupId,
          requestHash,
          reason,
          now,
          now + 30_000,
          now,
          now,
          id,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.terminated',?,? FROM tickets WHERE id=? AND phase='releasing'",
        params: [
          now,
          JSON.stringify({
            reason,
            ...(input.detail ? { detail: input.detail } : {}),
          }),
          id,
        ],
      },
    ]);
  }
}
