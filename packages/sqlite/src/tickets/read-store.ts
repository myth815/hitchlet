import type { Storage } from "../index.js";
import { delegatedAuthorityUntilSql } from "./delegation-authority.js";
type ReadRow = Record<string, string | number | bigint | null>;

/** Reads ticket facts and grants without interpreting the consumer workflow. */
export class SQLiteTicketReadStore {
  constructor(private readonly storage: Storage) {}

  ticketPage(
    consumerId: string,
    phase: string | null,
    created: number | null,
    id: string,
    limit: number,
  ) {
    return this.storage.all<ReadRow>(
      `SELECT t.id,t.consumer_id,t.phase,t.version,t.image_version_id,t.terminal_reason,t.cleanup_status,
             t.created_at_ms,t.updated_at_ms,t.ready_at_ms,t.released_at_ms,
             l.state AS lease_state,l.claimed_at_ms,l.expires_at_ms,
             ${delegatedAuthorityUntilSql("t.id")} AS authority_until_ms
      FROM tickets t LEFT JOIN leases l ON l.ticket_id=t.id
      WHERE t.consumer_id=? AND (? IS NULL OR t.phase=?)
        AND (? IS NULL OR t.created_at_ms<? OR (t.created_at_ms=? AND t.id>?))
      ORDER BY t.created_at_ms DESC,t.id ASC LIMIT ?`,
      [consumerId, phase, phase, created, created, created, id, limit],
    );
  }
  ticketDetail(ticketId: string, consumerId: string | null = null) {
    return this.storage.get<ReadRow>(
      `SELECT t.*, l.id AS lease_id,l.generation AS lease_generation,l.version AS lease_version,l.state AS lease_state,
      l.claim_by_ms,l.claimed_at_ms,l.expires_at_ms,l.renew_until_ms,l.revoked_at_ms,
      ${delegatedAuthorityUntilSql("t.id")} AS authority_until_ms,a.id AS environment_id,a.machine_id,a.node_id,a.image_artifact_id,n.backend_kind,ia.architecture,ia.guest_os,
      (SELECT id FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_id,
      (SELECT proposed_version FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_version,
      (SELECT proposed_expires_at_ms FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_expires,
      (SELECT decision_deadline_ms FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_deadline,n.observed_health,n.observed_at_ms,
      (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.provision' ORDER BY o.created_at_ms DESC LIMIT 1) AS execution_mode,
      (SELECT json_extract(b.binding_json,'$.disks') FROM checkout_storage_ticket_bindings b WHERE b.ticket_id=t.id AND b.owner_id=t.consumer_id) AS checkout_disks,
      (SELECT json_extract(o.intent_json,'$.saveOperationId') FROM operations o
        WHERE o.allocation_id=a.id AND o.generation=a.generation AND o.kind='allocation.cleanup'
          AND json_type(o.intent_json,'$.saveOperationId')='text' ORDER BY o.control_version LIMIT 1) AS save_operation_id,
      (SELECT json_extract(o.result_json,'$.returnHandoff.saveReceipt') FROM operations o
        WHERE o.allocation_id=a.id AND o.generation=a.generation AND o.kind='allocation.cleanup'
          AND json_type(o.result_json,'$.returnHandoff.saveReceipt.operationId')='text'
        ORDER BY o.control_version DESC LIMIT 1) AS save_receipt,
      EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
      EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked,
      (SELECT json_group_array(json_object('managedResourceId',m.id,'kind',m.kind,'retainUntilMs',m.retention_until_ms,'state',m.observed_state)) FROM managed_resources m WHERE m.allocation_id=a.id AND a.cleanup_status='blocked' AND m.observed_state<>'absent' AND m.cleanup_policy<>'keep') AS cleanup_blockers
      FROM tickets t LEFT JOIN leases l ON l.ticket_id=t.id LEFT JOIN allocations a ON a.ticket_id=t.id LEFT JOIN nodes n ON n.id=a.node_id LEFT JOIN image_artifacts ia ON ia.id=a.image_artifact_id
      WHERE t.id=? AND (? IS NULL OR t.consumer_id=?)`,
      [ticketId, consumerId, consumerId],
    );
  }
  ticketGrants(ticketId: string) {
    return this.storage.all<ReadRow>(
      "SELECT storage_profile_revision_id FROM ticket_storage_grants WHERE ticket_id=? ORDER BY id",
      [ticketId],
    );
  }
}
