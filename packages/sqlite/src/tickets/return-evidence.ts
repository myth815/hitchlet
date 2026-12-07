import {
  LeaseContractEvidenceKind,
  type TicketReturnCandidate,
  type TicketReturnEvidenceSource,
} from "@hitchlet/contracts/ticket-return";
import type { Storage } from "../index.js";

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
  implements TicketReturnEvidenceSource
{
  /**
   * Uses the controller's physical and contract ledger connection.
   * @param storage - SQLite query interface for the active controller.
   */
  public constructor(private readonly storage: Pick<Storage, "all">) {}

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
            FROM tickets t JOIN foundation_ticket_ledgers f ON f.id=t.id
            LEFT JOIN allocations a ON a.ticket_id=t.id AND a.purpose='tenant'
            LEFT JOIN leases l ON l.ticket_id=t.id AND l.allocation_id=a.id AND l.generation=a.generation
            LEFT JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.cleanup'
                AND o.generation=a.generation AND o.control_version=a.control_version AND o.state='succeeded'
                AND t.phase='released' AND a.observed_state='absent' AND a.cleanup_status='complete'
                AND l.state='revoked' AND json_type(o.result_json,'$.verifiedAbsentAtMs')='integer'
            WHERE t.phase IN ('releasing','released')
                AND (json_extract(f.snapshot_json,'$.tickets[0].status') IN ('offered','active')
                    OR (o.id IS NOT NULL AND json_extract(f.snapshot_json,'$.tickets[0].status')='recalling'))
            ORDER BY t.updated_at_ms, t.id LIMIT 64`);
    return facts.map(returnCandidate);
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
