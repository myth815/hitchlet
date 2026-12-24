import { StorageError, type Storage } from "../index.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import type {
  TicketDeadline,
  TicketDeadlineStore,
  TicketTermination,
} from "@hitchlet/tickets";
import { allocatedTerminationEffects } from "./termination-store.js";

type Row = Record<string, string | number | bigint | null>;

// A power command can supersede only an audit of the same allocation version.
const matchesPower = (alias: string) =>
  `${alias}.allocation_id=own.id AND ${alias}.generation=own.generation
   AND ${alias}.control_version=own.control_version
   AND ${alias}.runtime_identity_id=own.runtime_identity_id
   AND ${alias}.connection_revision_id=o.connection_revision_id
   AND ${alias}.kind='environment.power'`;
const expectedVmStop = `EXISTS (
  SELECT 1 FROM operations p WHERE ${matchesPower("p")} AND (
    (p.state IN ('running','unknown') AND p.deadline_ms>${sqliteCurrentTimeMs})
    OR (p.state='succeeded' AND p.updated_at_ms>=o.updated_at_ms)
    OR (own.observed_state IN ('stopped','unknown') AND p.state='succeeded'
      AND p.step_key IN ('shutdown','forceShutdown') AND json_extract(p.result_json,'$.observed')='stopped'
      AND p.id=(SELECT p2.id FROM operations p2 WHERE ${matchesPower("p2")}
         AND p2.state='succeeded' ORDER BY p2.rowid DESC LIMIT 1))
  )
)`;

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

  async terminateExpired(input: TicketTermination): Promise<boolean> {
    const { id, phase, version, reason, cleanupId, requestHash, now } = input;
    const auditedVmStop =
      reason === "resource_lost" &&
      input.detail === "native_vm_not_running" &&
      input.auditOperationId !== undefined;
    if (auditedVmStop && (await this.recordExpectedVmStop(input))) return false;
    const current = `id=? AND phase=? AND version=?
            AND (? IS NULL OR EXISTS(SELECT 1 FROM installations WHERE singleton=1 AND controller_epoch=?))
            AND (? IS NULL OR EXISTS(SELECT 1 FROM allocations a WHERE a.ticket_id=tickets.id AND a.desired_state='present' AND a.control_version=?))
            AND (? IS NULL OR EXISTS(
              SELECT 1 FROM operations o JOIN allocations own ON own.id=o.allocation_id
              WHERE o.id=? AND o.kind='allocation.provision' AND own.ticket_id=tickets.id
                AND o.owner_token=? AND o.version=? AND o.state='succeeded' AND o.controller_epoch=?
                AND o.locked_until_ms>max(?,${sqliteCurrentTimeMs})
                ${auditedVmStop ? `AND NOT ${expectedVmStop}` : ""}
            ))
            AND (? IS NULL OR CASE WHEN phase='ready' THEN EXISTS(
              SELECT 1 FROM leases l WHERE l.ticket_id=tickets.id AND (l.claimed_at_ms IS NOT NULL)=?
                AND ((l.claimed_at_ms IS NULL AND l.claim_by_ms<=?) OR l.expires_at_ms<=?)
            ) ELSE provision_deadline_ms<=? END)`;
    const fences = [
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
      now,
      input.verifyDueDeadline === true ? 1 : null,
      input.expectedFirstUse === undefined
        ? null
        : Number(input.expectedFirstUse),
      now,
      now,
      now,
    ] as const;
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE tickets SET phase='releasing',terminal_reason=?,cleanup_status='pending',termination_requested_at_ms=?,version=version+1,updated_at_ms=?
            WHERE ${current}`,
          params: [reason, now, now, ...fences],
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
        ...allocatedTerminationEffects({
          ticketId: id,
          cleanupId,
          requestHash,
          reason,
          now,
          ...(input.expectedControlVersion === undefined
            ? {}
            : { expectedControlVersion: input.expectedControlVersion }),
          ...(input.detail === undefined ? {} : { detail: input.detail }),
        }),
      ]);
      return true;
    } catch (error: unknown) {
      if (
        input.auditOperationId &&
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED" &&
        !(await this.db.get(`SELECT 1 FROM tickets WHERE ${current}`, fences))
      ) {
        // The Ticket or audit changed while inspection was in flight.
        if (auditedVmStop) await this.recordExpectedVmStop(input);
        return false;
      }
      throw error;
    }
  }

  private async recordExpectedVmStop(
    input: TicketTermination,
  ): Promise<boolean> {
    const { now } = input;
    const result = await this.db.run(
      `UPDATE operations AS o SET result_json=json_set(COALESCE(result_json,'{}'),'$.integrity',json(?)),
              owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
       WHERE o.id=? AND o.kind='allocation.provision' AND o.state='succeeded' AND o.owner_token=?
         AND o.version=? AND o.controller_epoch=? AND o.locked_until_ms>max(?,${sqliteCurrentTimeMs})
         AND o.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
         AND EXISTS (
           SELECT 1 FROM allocations own JOIN tickets t ON t.id=own.ticket_id
           WHERE own.id=o.allocation_id AND own.desired_state='present' AND own.generation=o.generation
             AND own.control_version=o.control_version AND own.control_version=?
             AND t.id=? AND t.phase=? AND t.version=? AND ${expectedVmStop}
         )`,
      [
        JSON.stringify({
          state: "unknown",
          reason: "native_vm_not_running",
          observedAtMs: now,
          nextCheckAtMs: now + 30_000,
        }),
        now,
        input.auditOperationId ?? null,
        input.auditToken ?? null,
        input.auditOperationVersion ?? null,
        input.expectedEpoch ?? null,
        now,
        input.expectedControlVersion ?? null,
        input.id,
        input.phase,
        input.version,
      ],
    );
    return result.changes === 1n;
  }
}
