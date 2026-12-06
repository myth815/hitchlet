import type { Storage } from "../../persistence/index.js";
import type { ReadRow } from "../../persistence/read-projection.js";

/**
 * Reads the owner's current lease facts for an environment access capability.
 * @param storage - The controller database.
 * @param ticketId - The original ticket.
 * @param consumerId - The authenticated owner.
 * @returns The matching context for access checks.
 */
export function readLeaseAccessContext(
  storage: Storage,
  ticketId: string,
  consumerId: string,
): Promise<ReadRow | undefined> {
  return storage.get<ReadRow>(
    `SELECT t.phase,t.request_json,l.id AS lease_id,l.generation,l.version AS lease_version,l.state AS lease_state,l.claimed_at_ms,l.expires_at_ms,
    a.desired_state,a.observed_state,a.ownership_json,a.actual_resources_json,a.access_secret_ref,
    (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.provision' ORDER BY o.created_at_ms DESC LIMIT 1) AS execution_mode,
    EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
    EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked
    FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
    WHERE t.id=? AND t.consumer_id=?`,
    [ticketId, consumerId],
  );
}
