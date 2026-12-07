import {
  AcceptedAcquireRequestSchema,
  LeaseRenewalViewSchema,
  TicketSummarySchema,
  type LeaseRenewalView,
} from "@hitchlet/contracts";
import type {
  ConfirmLeaseDecision,
  ExpiredFirstUseProposal,
  LeaseEnrollment,
} from "@hitchlet/contracts/lease-environment";
import type {
  FirstUseTimeoutTransition,
  TicketLifecycleSnapshot,
} from "@hitchlet/contracts/ticket-lifecycle";
import type {
  AutomaticLeaseCandidate,
  AutomaticLeaseCriteria,
  AutomaticLeaseWork,
  PendingRenewal,
  RenewableExecutionMode,
  RenewableLease,
  RenewalContext,
  RenewalProposal,
  RenewalReplay,
  RenewalScope,
  RenewalStore,
  RenewalSubmission,
  RenewalTerms,
} from "@hitchlet/leases";
import { StorageError, type Storage } from "../index.js";
import type { Statement } from "../protocol.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import { delegatedAuthorityUntilSql } from "./delegation-authority.js";
import { SQLiteHitchletTicketLedger } from "./hitchlet-ticket-ledger.js";
import { renewalDeadlineFence } from "./foundation-lease-window.js";
import { SQLiteTicketTerminationStore } from "./termination-store.js";

type Row = Record<string, string | number | bigint | null>;

/** Committed identity for the Ticket and Lease bound to an expired first-use proposal. */
interface ExpiredFirstUseTarget {
  /** Ticket facts exposed for its lifecycle decision. */
  readonly ticket: TicketLifecycleSnapshot;
  /** Ticket owner, included in the guarded termination. */
  readonly consumerId: string;
  /** Lease and Environment generation to match during termination. */
  readonly generation: number;
}

/** Persists lease decisions and translates the SQLite facts for the lease use case. */
export class SQLiteRenewalStore
  implements RenewalStore, AutomaticLeaseWork, LeaseEnrollment
{
  private readonly ticketLedger: SQLiteHitchletTicketLedger;

  constructor(
    private readonly db: Storage,
    now: () => number = Date.now,
  ) {
    this.ticketLedger = new SQLiteHitchletTicketLedger(db, now);
  }

  async context(
    ticketId: string,
    consumerId: string,
  ): Promise<RenewalContext | undefined> {
    const row = await this.readLease(ticketId, consumerId);
    if (!row) return undefined;
    return {
      ...leaseFacts(row),
      automatic: Number(row.automatic_lease) === 1,
      startsAt: milliseconds(row.starts_at_ms),
      automaticHorizonSeconds: milliseconds(
        row.automatic_lease_horizon_seconds,
      ),
      readTerms: readFrozenTerms.bind(undefined, row.request_json),
    };
  }

  async replay(
    consumerId: string,
    key: string,
    scope: RenewalScope,
  ): Promise<RenewalReplay | undefined> {
    const row = await this.idempotency(consumerId, key, scope);
    return (
      row && {
        requestHash: String(row.request_hash),
        renewalId: typeof row.renewal_id === "string" ? row.renewal_id : null,
      }
    );
  }

  async propose(input: RenewalProposal): Promise<RenewalSubmission> {
    try {
      await this.createPending(input);
      return "created";
    } catch (error: unknown) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        return "version_changed";
      if (error instanceof StorageError && error.code === "STORAGE_CONSTRAINT")
        return "constraint_conflict";
      throw error;
    }
  }

  async hasPending(ticketId: string, consumerId: string): Promise<boolean> {
    return (await this.pendingForTicket(ticketId, consumerId)) !== undefined;
  }

  async pending(now: number): Promise<readonly PendingRenewal[]> {
    const rows = await this.pendingRows(now);
    const candidates: PendingRenewal[] = [];
    for (const row of rows) {
      if (
        typeof row.id !== "string" ||
        typeof row.ticket_id !== "string" ||
        typeof row.consumer_id !== "string"
      )
        continue;
      candidates.push({
        ...leaseFacts(row),
        id: row.id,
        ticketId: row.ticket_id,
        consumerId: row.consumer_id,
        leaseId: String(row.lease_id),
        expectedVersion: Number(row.expected_version),
        proposedVersion: Number(row.proposed_version),
        proposedExpiresAt: milliseconds(row.proposed_expires_at_ms),
        decisionDeadline: milliseconds(row.decision_deadline_ms),
        initial: Number(row.is_initial_claim) === 1,
      });
    }
    return candidates;
  }

  async confirm(input: ConfirmLeaseDecision): Promise<boolean> {
    return this.commitDecision(input, false);
  }

  async confirmFirstUse(input: ConfirmLeaseDecision): Promise<boolean> {
    return this.commitDecision(input, true);
  }

  private async commitDecision(
    input: ConfirmLeaseDecision,
    initial: boolean,
  ): Promise<boolean> {
    try {
      await this.confirmPending(input, initial);
      return true;
    } catch (error: unknown) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "STORAGE_CAS_FAILED"
      )
        return false;
      throw error;
    }
  }

  async rejectChanged(renewalId: string, now: number): Promise<void> {
    const rejection: string = JSON.stringify({
      code: "lease_or_authorization_changed",
    });
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE lease_renewals SET state='rejected',rejection_json=?,version=version+1,updated_at_ms=? WHERE id=? AND state='pending'",
        params: [rejection, now, renewalId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='failed',result_json=?,version=version+1,updated_at_ms=? WHERE id=(SELECT operation_id FROM lease_renewals WHERE id=?) AND state='planned'",
        params: [rejection, now, renewalId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE idempotency_keys SET response_status=409 WHERE renewal_id=?",
        params: [renewalId],
      },
    ]);
  }

  async rejectExpiredRenewal(renewalId: string, now: number): Promise<boolean> {
    try {
      await this.db.batchTransaction(
        this.expiredProposalStatements(renewalId, now, false),
      );
      return true;
    } catch (error: unknown) {
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED"
      ) {
        const pending = await this.db.get(
          "SELECT 1 FROM lease_renewals WHERE id=? AND state='pending' AND is_initial_claim=0 AND decision_deadline_ms<=?",
          [renewalId, now],
        );
        if (!pending) return false;
      }
      throw error;
    }
  }

  /**
   * Reads the original Ticket and Lease identity behind an expired first-use proposal.
   * @param proposal - Expired decision identified by the Lease workflow.
   * @returns The current Ticket and Lease facts, if the proposal remains pending.
   */
  public async expiredFirstUseTarget(
    proposal: ExpiredFirstUseProposal,
  ): Promise<ExpiredFirstUseTarget | undefined> {
    const row = await this.db.get<Row>(
      "SELECT t.id,t.phase,t.version,t.consumer_id,l.generation,l.claimed_at_ms FROM lease_renewals r JOIN leases l ON l.id=r.lease_id JOIN tickets t ON t.id=l.ticket_id WHERE r.id=? AND r.state='pending' AND r.is_initial_claim=1 AND r.decision_deadline_ms<=?",
      [proposal.renewalId, proposal.now],
    );
    if (!row) return undefined;
    return {
      ticket: {
        ticketId: String(row.id),
        phase: TicketSummarySchema.shape.phase.parse(row.phase),
        version: Number(row.version),
        firstUseConfirmed: row.claimed_at_ms !== null,
      },
      consumerId: String(row.consumer_id),
      generation: Number(row.generation),
    };
  }

  /**
   * Rejects the expired proposal and commits the Ticket return it authorizes.
   * @param proposal - Original decision, time and cleanup identity.
   * @param target - Current Ticket owner and Lease generation.
   * @param transition - Return plan calculated by the Ticket lifecycle.
   * @returns Whether this transaction committed the proposal rejection.
   */
  public async commitExpiredFirstUse(
    proposal: ExpiredFirstUseProposal,
    target: ExpiredFirstUseTarget,
    transition: FirstUseTimeoutTransition | undefined,
  ): Promise<boolean> {
    const { renewalId, cleanupId, now } = proposal;
    const statements: Statement[] = [
      ...this.expiredProposalStatements(renewalId, now, true),
    ];
    if (transition) {
      statements.push({
        kind: "run",
        sql: `UPDATE leases SET updated_at_ms=updated_at_ms
          WHERE ticket_id=? AND generation=? AND state='active' AND claimed_at_ms IS NULL
            AND EXISTS(SELECT 1 FROM lease_renewals r
              WHERE r.id=? AND r.lease_id=leases.id AND r.expected_version=leases.version)`,
        params: [transition.ticketId, target.generation, renewalId],
        expectChanges: 1,
      });
      statements.push(
        ...new SQLiteTicketTerminationStore(
          this.db,
        ).allocatedTerminationStatements({
          ticketId: transition.ticketId,
          consumerId: target.consumerId,
          phase: transition.from,
          version: transition.expectedVersion,
          reason: transition.reason,
          expectedFirstUse: transition.expectedFirstUse,
          generation: target.generation,
          operationId: cleanupId,
          now,
        }),
      );
    }
    try {
      await this.db.batchTransaction(statements);
      return true;
    } catch (error: unknown) {
      if (
        error instanceof StorageError &&
        error.code === "STORAGE_CAS_FAILED" &&
        !(await this.expiredFirstUseTarget(proposal))
      ) {
        return false;
      }
      throw error;
    }
  }

  async read(
    ticketId: string,
    consumerId: string,
    renewalId: string,
  ): Promise<LeaseRenewalView | null> {
    const row = await this.renewal(ticketId, consumerId, renewalId);
    if (!row) return null;
    const state = String(row.state);
    const rejection = row.rejection_json
      ? (JSON.parse(String(row.rejection_json)) as unknown)
      : null;
    return LeaseRenewalViewSchema.parse({
      id: row.id,
      leaseId: row.lease_id,
      proposedVersion: Number(row.proposed_version),
      proposedExpiresAt: iso(row.proposed_expires_at_ms),
      isInitialClaim: Number(row.is_initial_claim) === 1,
      decisionDeadline: iso(row.decision_deadline_ms),
      createdAt: iso(row.created_at_ms),
      updatedAt: iso(row.updated_at_ms),
      state,
      reasonCode:
        state === "rejected" || state === "cancelled"
          ? rejectionCode(rejection)
          : null,
      confirmedReceipt:
        state === "confirmed" && row.confirmed_receipt_json
          ? JSON.parse(String(row.confirmed_receipt_json))
          : null,
    });
  }

  private readLease(
    ticketId: string,
    consumerId: string,
  ): Promise<Row | undefined> {
    return this.db.get<Row>(
      `SELECT t.id,t.consumer_id,t.phase,t.request_json,json_extract(t.accepted_contract_json,'$.automaticLease') AS automatic_lease,
      json_extract(t.accepted_contract_json,'$.automaticLeaseHorizonSeconds') AS automatic_lease_horizon_seconds,
      l.id AS lease_id,l.generation,l.version AS lease_version,l.state AS lease_state,
      l.starts_at_ms,l.claim_by_ms,l.claimed_at_ms,l.expires_at_ms,l.renew_until_ms,l.allocation_id,
      ${delegatedAuthorityUntilSql("t.id")} AS authority_until_ms,a.control_version,a.runtime_identity_id,a.image_artifact_id,
      (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.provision' ORDER BY o.created_at_ms DESC LIMIT 1) AS execution_mode,
      EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
      EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked
      FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id WHERE t.id=? AND t.consumer_id=?`,
      [ticketId, consumerId],
    );
  }
  private idempotency(
    consumerId: string,
    key: string,
    scope: RenewalScope,
  ): Promise<Row | undefined> {
    return this.db.get<Row>(
      "SELECT request_hash,renewal_id FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=?",
      [consumerId, scope, key],
    );
  }

  /** Finds first acceptance and due renewals within an expressly approved usage window. */
  async automaticCandidates(
    criteria: AutomaticLeaseCriteria,
  ): Promise<readonly AutomaticLeaseCandidate[]> {
    const rows = await this.db.all<Row>(
      `SELECT t.id AS ticket_id,t.consumer_id,l.generation,l.version AS lease_version,
      l.claimed_at_ms,l.claim_by_ms,l.expires_at_ms,l.renew_until_ms,l.starts_at_ms,
      json_extract(t.accepted_contract_json,'$.automaticLeaseHorizonSeconds') AS automatic_horizon_seconds,
      json_extract(t.request_json,'$.lease.requestedSeconds') AS requested_seconds
      FROM tickets t JOIN leases l ON l.ticket_id=t.id
      WHERE t.phase='ready' AND json_extract(t.accepted_contract_json,'$.automaticLease')=1
      AND l.state='active' AND l.expires_at_ms>? AND l.renew_until_ms>?
      AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>?
      AND ((l.claimed_at_ms IS NULL AND l.claim_by_ms>?) OR
        (l.claimed_at_ms IS NOT NULL
          AND l.expires_at_ms<MIN(l.renew_until_ms,l.starts_at_ms+1000*json_extract(t.accepted_contract_json,'$.automaticLeaseHorizonSeconds'),
            COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807))
          AND l.expires_at_ms<=?+MAX(?,MIN(?,?*json_extract(t.request_json,'$.lease.requestedSeconds')))))
      AND NOT EXISTS(SELECT 1 FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending')
      AND NOT EXISTS(SELECT 1 FROM idempotency_keys k WHERE k.consumer_id=t.consumer_id AND k.ticket_id=t.id
        AND k.route_scope='tickets.lease_automatic' AND k.idempotency_key=t.id||':'||l.generation||':'||l.version)
      ORDER BY CASE WHEN l.claimed_at_ms IS NULL THEN MIN(l.expires_at_ms,l.claim_by_ms) ELSE l.expires_at_ms END,t.id LIMIT 100`,
      [
        criteria.nowMs,
        criteria.nowMs,
        criteria.nowMs,
        criteria.nowMs,
        criteria.nowMs,
        criteria.minimumAdvanceMs,
        criteria.maximumAdvanceMs,
        criteria.advancePerRequestedSecondMs,
      ],
    );
    return rows.map(projectAutomaticCandidate);
  }

  /** Checks whether the owner submitted this Ticket for automatic lease handling. */
  async isAutomaticTicket(
    consumerId: string,
    ticketId: string,
  ): Promise<boolean> {
    return (
      (await this.db.get<{ enrolled: number | bigint }>(
        "SELECT 1 AS enrolled FROM tickets WHERE id=? AND consumer_id=? AND json_extract(accepted_contract_json,'$.automaticLease')=1",
        [ticketId, consumerId],
      )) !== undefined
    );
  }
  private pendingForTicket(
    ticketId: string,
    consumerId: string,
  ): Promise<Row | undefined> {
    return this.db.get<Row>(
      "SELECT r.id FROM lease_renewals r JOIN leases l ON l.id=r.lease_id JOIN tickets t ON t.id=l.ticket_id WHERE t.id=? AND t.consumer_id=? AND r.state='pending' LIMIT 1",
      [ticketId, consumerId],
    );
  }
  private pendingRows(now: number): Promise<Row[]> {
    return this.db.all<Row>(
      `SELECT r.*,l.id AS lease_id,l.generation,l.version AS lease_version,l.state AS lease_state,l.claimed_at_ms,l.claim_by_ms,l.expires_at_ms,l.renew_until_ms,
      t.id AS ticket_id,t.consumer_id,t.phase,t.request_json,
      ${delegatedAuthorityUntilSql("t.id")} AS authority_until_ms,a.control_version,a.id AS allocation_id,o.intent_json,json_extract(o.intent_json,'$.executionMode') AS execution_mode,
      EXISTS(SELECT 1 FROM profile_grant_revocations p WHERE p.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
      EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations p ON p.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked
      FROM lease_renewals r JOIN leases l ON l.id=r.lease_id JOIN tickets t ON t.id=l.ticket_id JOIN allocations a ON a.id=l.allocation_id JOIN operations o ON o.id=r.operation_id WHERE r.state='pending' ORDER BY r.created_at_ms LIMIT 100`,
      [],
    );
  }
  private async createPending(input: RenewalProposal): Promise<void> {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO operations(id,allocation_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
        SELECT ?,a.id,a.generation,a.control_version,i.controller_epoch,'lease.renew',?,?,'planned',?,json_object('executionMode',?,'renewalId',?,'ticketId',?),?,?,?,? FROM allocations a JOIN installations i ON i.singleton=1 WHERE a.ticket_id=?`,
        params: [
          input.operationId,
          input.renewalId,
          `lease:${input.renewalId}`,
          input.requestHash,
          input.executionMode,
          input.renewalId,
          input.ticketId,
          input.now,
          input.decisionDeadline,
          input.now,
          input.now,
          input.ticketId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `INSERT INTO lease_renewals(id,lease_id,operation_id,expected_version,proposed_version,proposed_expires_at_ms,is_initial_claim,decision_deadline_ms,state,version,created_at_ms,updated_at_ms)
        SELECT ?,l.id,?,?,?, ?,? ,?,'pending',1,?,? FROM leases l JOIN tickets t ON t.id=l.ticket_id WHERE t.id=? AND t.consumer_id=? AND t.phase='ready' AND l.generation=? AND l.version=? AND l.state='active' AND l.expires_at_ms>? AND ?>? AND NOT EXISTS(SELECT 1 FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending')
        AND (NOT EXISTS(SELECT 1 FROM hitchlet_ticket_relations rel WHERE rel.ticket_id=t.id) OR
          (?<=${delegatedAuthorityUntilSql("t.id")} AND ?>${sqliteCurrentTimeMs}))
        AND (?=0 OR (json_extract(t.accepted_contract_json,'$.automaticLease')=1 AND
          ((?=1 AND l.claimed_at_ms IS NULL) OR
           (?=0 AND l.claimed_at_ms IS NOT NULL AND l.expires_at_ms<? AND
             ?<=MIN(l.renew_until_ms,l.starts_at_ms+1000*json_extract(t.accepted_contract_json,'$.automaticLeaseHorizonSeconds'))))))
        AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id)
        AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)`,
        params: [
          input.renewalId,
          input.operationId,
          input.expectedVersion,
          input.expectedVersion + 1,
          input.proposedExpiresAt,
          input.initial ? 1 : 0,
          input.decisionDeadline,
          input.now,
          input.now,
          input.ticketId,
          input.consumerId,
          input.generation,
          input.expectedVersion,
          input.now,
          input.decisionDeadline,
          input.now,
          input.proposedExpiresAt,
          input.decisionDeadline,
          input.idempotencyScope === "tickets.lease_automatic" ? 1 : 0,
          input.initial ? 1 : 0,
          input.initial ? 1 : 0,
          input.proposedExpiresAt,
          input.proposedExpiresAt,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,ticket_id,renewal_id,response_status,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,?,?,?,?,?,202,?,?,?)",
        params: [
          input.consumerId,
          input.idempotencyScope,
          input.key,
          input.requestHash,
          input.ticketId,
          input.renewalId,
          JSON.stringify({ renewalId: input.renewalId }),
          input.now,
          input.now + 7 * 86400000,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) SELECT 'ticket',t.id,t.version,'lease.renewal_pending',t.consumer_id,?,? FROM tickets t WHERE t.id=?",
        params: [
          input.now,
          JSON.stringify({
            renewalId: input.renewalId,
            proposedVersion: input.expectedVersion + 1,
          }),
          input.ticketId,
        ],
      },
    ]);
  }
  private async confirmPending(
    input: ConfirmLeaseDecision,
    initial: boolean,
  ): Promise<void> {
    const {
      renewalId,
      ticketId,
      consumerId,
      now,
      claimedAt,
      receipt,
    }: ConfirmLeaseDecision = input;
    const receiptJson: string = JSON.stringify(receipt);
    const statements: readonly Statement[] = [
      renewalDeadlineFence(renewalId, Date.parse(receipt.renewUntil)),
      {
        kind: "run",
        sql: `UPDATE leases SET claimed_at_ms=coalesce(claimed_at_ms,?),last_renewed_at_ms=?,expires_at_ms=(SELECT proposed_expires_at_ms FROM lease_renewals WHERE id=?),version=version+1,updated_at_ms=? WHERE id=(SELECT lease_id FROM lease_renewals WHERE id=?) AND state='active' AND version=(SELECT expected_version FROM lease_renewals WHERE id=?) AND expires_at_ms>? AND EXISTS(
        SELECT 1 FROM lease_renewals r JOIN tickets t ON t.id=(SELECT ticket_id FROM leases WHERE id=r.lease_id) JOIN allocations a ON a.id=(SELECT allocation_id FROM leases WHERE id=r.lease_id) JOIN operations o ON o.id=r.operation_id
        WHERE r.id=? AND r.state='pending' AND r.is_initial_claim=? AND r.decision_deadline_ms>? AND t.id=? AND t.consumer_id=? AND t.phase='ready' AND a.desired_state='present' AND a.generation=(SELECT generation FROM leases WHERE id=r.lease_id)
        AND a.control_version=o.control_version AND o.generation=a.generation AND o.kind='lease.renew'
        AND json_extract(o.intent_json,'$.executionMode') IN ('simulator','portainer','tart','hyperv')
        AND json_extract(o.intent_json,'$.executionMode')=(SELECT json_extract(p.intent_json,'$.executionMode') FROM operations p WHERE p.allocation_id=a.id AND p.kind='allocation.provision' ORDER BY p.created_at_ms DESC LIMIT 1)
        AND (r.is_initial_claim=0 OR (SELECT claim_by_ms FROM leases WHERE id=r.lease_id)>?) AND (SELECT renew_until_ms FROM leases WHERE id=r.lease_id)>?
        AND r.proposed_expires_at_ms<=(SELECT renew_until_ms FROM leases WHERE id=r.lease_id)
        AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations p WHERE p.network_profile_revision_id=t.network_profile_revision_id)
        AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations p ON p.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id))`,
        params: [
          claimedAt,
          now,
          renewalId,
          now,
          renewalId,
          renewalId,
          now,
          renewalId,
          initial ? 1 : 0,
          now,
          ticketId,
          consumerId,
          now,
          now,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE lease_renewals SET state='confirmed',confirmed_receipt_json=?,version=version+1,updated_at_ms=? WHERE id=? AND state='pending'",
        params: [receiptJson, now, renewalId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='succeeded',result_json=?,version=version+1,updated_at_ms=? WHERE id=(SELECT operation_id FROM lease_renewals WHERE id=?) AND state='planned'",
        params: [receiptJson, now, renewalId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE idempotency_keys SET response_status=200,safe_response_json=? WHERE renewal_id=?",
        params: [JSON.stringify({ renewalId }), renewalId],
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) SELECT 'ticket',t.id,t.version,'lease.renewed',t.consumer_id,?,? FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN lease_renewals r ON r.lease_id=l.id WHERE r.id=?",
        params: [now, JSON.stringify({ renewalId }), renewalId],
      },
    ];
    if (initial) {
      await this.ticketLedger.acceptFirstUse(
        ticketId,
        consumerId,
        renewalId,
        statements,
      );
      return;
    }
    await this.db.batchTransaction(statements);
  }
  /** Builds the versioned rejection for the original proposal, operation and idempotency receipt. */
  private expiredProposalStatements(
    renewalId: string,
    now: number,
    firstUse: boolean,
  ): readonly Statement[] {
    return [
      {
        kind: "run",
        sql: "UPDATE lease_renewals SET state='rejected',rejection_json=json_object('code','decision_deadline_expired'),version=version+1,updated_at_ms=? WHERE id=? AND state='pending' AND is_initial_claim=? AND decision_deadline_ms<=?",
        params: [now, renewalId, firstUse ? 1 : 0, now],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='failed',result_json=json_object('code','decision_deadline_expired'),version=version+1,updated_at_ms=? WHERE id=(SELECT operation_id FROM lease_renewals WHERE id=?) AND state='planned'",
        params: [now, renewalId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE idempotency_keys SET response_status=409 WHERE renewal_id=?",
        params: [renewalId],
      },
    ];
  }

  private renewal(
    ticketId: string,
    consumerId: string,
    renewalId: string,
  ): Promise<Row | undefined> {
    return this.db.get<Row>(
      `SELECT r.*,l.id AS lease_id FROM lease_renewals r JOIN leases l ON l.id=r.lease_id JOIN tickets t ON t.id=l.ticket_id
      WHERE t.id=? AND t.consumer_id=? AND r.id=?`,
      [ticketId, consumerId, renewalId],
    );
  }
}

function projectAutomaticCandidate(row: Row): AutomaticLeaseCandidate {
  return {
    ticketId: String(row.ticket_id),
    consumerId: String(row.consumer_id),
    generation: Number(row.generation),
    leaseVersion: Number(row.lease_version),
    claimedAtMs: milliseconds(row.claimed_at_ms),
    claimByMs: milliseconds(row.claim_by_ms),
    expiresAtMs: Number(row.expires_at_ms),
    renewUntilMs: Number(row.renew_until_ms),
    startsAtMs: Number(row.starts_at_ms),
    automaticHorizonSeconds: Number(row.automatic_horizon_seconds),
    requestedSeconds: Number(row.requested_seconds),
  };
}

function leaseFacts(row: Row): RenewableLease {
  const authorityUntilMs: number | null = milliseconds(row.authority_until_ms);
  return {
    ...(authorityUntilMs === null ? {} : { authorityUntilMs }),
    phase: String(row.phase),
    state: String(row.lease_state),
    grantRevoked:
      row.network_revoked === 1 ||
      row.network_revoked === 1n ||
      row.storage_revoked === 1 ||
      row.storage_revoked === 1n,
    executionMode: executionMode(row.execution_mode),
    generation: Number(row.generation),
    version: Number(row.lease_version),
    claimBy: milliseconds(row.claim_by_ms),
    claimedAt: milliseconds(row.claimed_at_ms),
    expiresAt: milliseconds(row.expires_at_ms),
    renewUntil: milliseconds(row.renew_until_ms),
  };
}

function executionMode(mode: unknown): RenewableExecutionMode | undefined {
  return mode === "simulator" ||
    mode === "portainer" ||
    mode === "tart" ||
    mode === "hyperv"
    ? mode
    : undefined;
}

function milliseconds(value: unknown): number | null {
  const time = typeof value === "bigint" ? Number(value) : value;
  return typeof time === "number" && Number.isSafeInteger(time) ? time : null;
}

function iso(value: unknown): string {
  return new Date(milliseconds(value) ?? 0).toISOString();
}

function readFrozenTerms(value: unknown): RenewalTerms {
  if (typeof value !== "string") throw new Error("Persisted JSON unavailable");
  return AcceptedAcquireRequestSchema.parse(JSON.parse(value)).lease;
}

function rejectionCode(value: unknown): string {
  if (
    value &&
    typeof value === "object" &&
    "code" in value &&
    typeof value.code === "string"
  )
    return value.code;
  return "renewal_rejected";
}
