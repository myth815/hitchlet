import {
  LeaseContractEvidenceKind,
  type TicketBranchClosure,
  type TicketBranchReturnStore,
  type TicketBranchTermination,
  type TicketReturnCandidate,
  type TicketReturnEvidenceSource,
} from "@hitchlet/contracts/ticket-return";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { childReturnsSettledSql } from "./branch-return-fence.js";
import { allocatedTerminationEffects } from "./termination-store.js";

// Only closing ancestors with children and expired delegated authorities seed the scan.
// UNION keeps one Ticket when two closures overlap while traversing an arbitrary hierarchy.
const restrictedBranchesSql = `WITH RECURSIVE
  branch_clock(now_ms) AS MATERIALIZED (SELECT max(?,${sqliteCurrentTimeMs})),
  ended_branch(ticket_id) AS (
    SELECT r.parent_ticket_id
      FROM hitchlet_ticket_relations r JOIN tickets p ON p.id=r.parent_ticket_id
      WHERE p.phase IN ('releasing','released')
    UNION
    SELECT r.ticket_id FROM hitchlet_ticket_relations r, branch_clock c
      WHERE r.authority_until_ms<=c.now_ms
    UNION
    SELECT r.ticket_id
      FROM hitchlet_ticket_relations r JOIN ended_branch b ON b.ticket_id=r.parent_ticket_id
  )`;

// Let the closing ancestor write Recall first so Foundation preserves inherited recall provenance.
const noPendingAncestorRecall = `NOT EXISTS (
  WITH RECURSIVE ancestors(ticket_id) AS (
    SELECT parent_ticket_id FROM hitchlet_ticket_relations WHERE ticket_id=t.id
    UNION
    SELECT r.parent_ticket_id FROM hitchlet_ticket_relations r
      JOIN ancestors a ON a.ticket_id=r.ticket_id
  )
  SELECT 1 FROM ancestors a
    JOIN tickets ancestor ON ancestor.id=a.ticket_id AND ancestor.phase IN ('releasing','released')
    JOIN json_each(f.snapshot_json,'$.tickets') state
      ON json_extract(state.value,'$.id')=a.ticket_id
    WHERE json_extract(state.value,'$.status') IN ('offered','active')
)`;

/** Persisted termination and its verified cleanup row, when available. */
interface TerminationFact {
  /** Original Ticket identifier. */
  readonly ticketId: string;
  /** Durable reason for ending the Ticket. */
  readonly reason: string;
  /** Allocation tied to the Ticket. */
  readonly allocationId: string | null;
  /** Lease of the selected allocation and generation. */
  readonly leaseId: string | null;
  /** Physical allocation generation. */
  readonly generation: bigint | null;
  /** Verified successful cleanup operation. */
  readonly cleanupOperationId: string | null;
  /** Allocation control version covered by the cleanup. */
  readonly cleanupControlVersion: bigint | null;
}

/** Reads return candidates and their verified resource evidence in one SQLite query. */
export class SQLiteTicketReturnEvidenceSource
  implements TicketReturnEvidenceSource, TicketBranchReturnStore
{
  /**
   * Uses the controller's physical and contract ledger connection.
   * @param storage - SQLite query interface for the active controller.
   */
  public constructor(
    private readonly storage: Pick<Storage, "all" | "batchTransaction">,
  ) {}

  /**
   * Finds contracts still awaiting recall or settlement.
   * @returns Candidates in durable scan order, with evidence once cleanup is verified.
   */
  public async pendingReturns(): Promise<readonly TicketReturnCandidate[]> {
    const facts: readonly TerminationFact[] = await this.storage
      .all<TerminationFact>(`
            SELECT t.id AS ticketId, t.terminal_reason AS reason, a.id AS allocationId,
                l.id AS leaseId, a.generation AS generation, o.id AS cleanupOperationId,
                o.control_version AS cleanupControlVersion
            FROM tickets t
            LEFT JOIN hitchlet_ticket_relations r ON r.ticket_id=t.id
            JOIN foundation_ticket_ledgers f ON f.id=COALESCE(r.root_ticket_id,t.id)
            JOIN json_each(f.snapshot_json,'$.tickets') contract
              ON json_extract(contract.value,'$.id')=t.id
            LEFT JOIN allocations a ON a.ticket_id=t.id AND a.purpose='tenant'
            LEFT JOIN leases l ON l.ticket_id=t.id AND l.allocation_id=a.id AND l.generation=a.generation
            LEFT JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.cleanup'
                AND o.generation=a.generation AND o.control_version=a.control_version AND o.state='succeeded'
                AND t.phase='released' AND a.observed_state='absent' AND a.cleanup_status='complete'
                AND l.state='revoked' AND json_type(o.result_json,'$.verifiedAbsentAtMs')='integer'
            WHERE t.phase IN ('releasing','released')
                AND ((json_extract(contract.value,'$.status') IN ('offered','active')
                        AND ${noPendingAncestorRecall})
                    OR (o.id IS NOT NULL AND json_extract(contract.value,'$.status')='recalling'
                        AND ${childReturnsSettledSql("t.id")}))
            ORDER BY t.updated_at_ms, t.id LIMIT 64`);
    return facts.map(returnCandidate);
  }

  /**
   * Reads operational descendants that must end, including withdrawn unallocated offers.
   * @param now - Current controller time for delegated expiry.
   * @returns Deterministically ordered live Tickets and their termination cause.
   */
  public async pendingBranchReturns(
    now: number,
  ): Promise<readonly TicketBranchClosure[]> {
    const rows: readonly (Omit<TicketBranchClosure, "version"> & {
      version: number | bigint;
    })[] = await this.storage.all<
      Omit<TicketBranchClosure, "version"> & { version: number | bigint }
    >(
      `${restrictedBranchesSql}
           SELECT t.id AS ticketId,t.phase,t.version,
             CASE WHEN r.authority_until_ms<=c.now_ms THEN 'delegation_expired'
               ELSE 'parent_ticket_recalled' END AS cause
           FROM ended_branch b
           JOIN hitchlet_ticket_relations r ON r.ticket_id=b.ticket_id
           JOIN tickets t ON t.id=b.ticket_id CROSS JOIN branch_clock c
           WHERE t.phase IN ('queued','reserved','provisioning','ready')
           ORDER BY t.updated_at_ms,t.id LIMIT 64`,
      [now],
    );
    return rows.map(branchClosure);
  }

  /**
   * Ends the selected Ticket under the branch authority fence and persists normal cleanup.
   * @param input - Domain's legal Ticket transition and stable operation metadata.
   */
  public async terminateBranchTicket(
    input: TicketBranchTermination,
  ): Promise<void> {
    const {
      transition,
      cause,
      now,
      cleanupId,
      requestHash,
    }: TicketBranchTermination = input;
    const releaseQueued: boolean = transition.to === "released";
    const statements: Statement[] = [
      {
        kind: "run",
        sql: `${restrictedBranchesSql}
          UPDATE tickets SET phase=?,terminal_reason=?,cleanup_status=?,
            termination_requested_at_ms=CASE WHEN ?='releasing' THEN ? ELSE NULL END,
            released_at_ms=CASE WHEN ?='released' THEN ? ELSE NULL END,
            version=version+1,updated_at_ms=?
          WHERE id=? AND version=? AND phase=?
            AND EXISTS(SELECT 1 FROM ended_branch b
              JOIN hitchlet_ticket_relations r ON r.ticket_id=b.ticket_id
              WHERE b.ticket_id=tickets.id)`,
        params: [
          now,
          transition.to,
          transition.reason,
          releaseQueued ? "not_needed" : "pending",
          transition.to,
          now,
          transition.to,
          now,
          now,
          transition.ticketId,
          transition.expectedVersion,
          transition.from,
        ],
        expectChanges: 1,
      },
    ];
    if (releaseQueued) {
      statements.push({
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.released',?,? FROM tickets WHERE id=? AND phase='released'",
        params: [
          now,
          JSON.stringify({ reason: transition.reason, detail: cause }),
          transition.ticketId,
        ],
      });
    } else {
      statements.push(
        ...allocatedTerminationEffects({
          ticketId: transition.ticketId,
          cleanupId,
          requestHash,
          reason: transition.reason,
          detail: cause,
          now,
        }),
      );
    }
    try {
      await this.storage.batchTransaction(statements);
    } catch (error: unknown) {
      if (
        !(error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
      ) {
        throw error;
      }
      // Another lane may already have ended this Ticket. Retain a failed cleanup write for retry.
      const pending = await this.storage.all<{ id: string }>(
        "SELECT id FROM tickets WHERE id=? AND version=? AND phase=?",
        [transition.ticketId, transition.expectedVersion, transition.from],
      );
      if (pending.length !== 0) throw error;
    }
  }
}

/**
 * Converts the verified projection into contract evidence when all identifiers are present.
 * @param fact - Termination and its matching cleanup projection from SQLite.
 * @returns A return candidate with either complete evidence or a pending recall.
 */
function returnCandidate(fact: TerminationFact): TicketReturnCandidate {
  const {
    ticketId,
    reason,
    allocationId,
    leaseId,
    generation,
    cleanupOperationId,
    cleanupControlVersion,
  }: TerminationFact = fact;
  if (
    allocationId === null ||
    leaseId === null ||
    generation === null ||
    cleanupOperationId === null ||
    cleanupControlVersion === null
  ) {
    return { ticketId, reason, evidence: null };
  }
  return {
    ticketId,
    reason,
    evidence: {
      kind: LeaseContractEvidenceKind.Cleanup,
      ticketId,
      allocationId,
      leaseId,
      generation: Number(generation),
      controlVersion: Number(cleanupControlVersion),
      operationId: cleanupOperationId,
    },
  };
}

/**
 * Converts a SQLite version into the domain's branch-closure facts.
 * @param row - Observed closing authority and live operational Ticket.
 * @returns Closure facts at the observed Ticket version.
 */
function branchClosure(
  row: Omit<TicketBranchClosure, "version"> & { version: number | bigint },
): TicketBranchClosure {
  return { ...row, version: Number(row.version) };
}
