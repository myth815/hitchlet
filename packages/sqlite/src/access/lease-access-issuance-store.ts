import type {
  LeaseAccessConfirmation,
  LeaseAccessIdempotency,
} from "@hitchlet/access";
import { SQLiteIdempotencyStore } from "../idempotency-store.js";
import { StorageError, type Storage } from "../index.js";
import { delegatedAuthorityUntilSql } from "../tickets/delegation-authority.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";

/** Persists only the safe completion of an owner-scoped Access command. */
export class SQLiteLeaseAccessIssuanceStore implements LeaseAccessIdempotency {
  /** Existing owner-scoped Ticket idempotency journal. */
  private readonly journal: SQLiteIdempotencyStore;

  /**
   * Connects the Access completion to the Controller's writer.
   * @param storage - SQLite adapter for the live ledger.
   */
  public constructor(private readonly storage: Storage) {
    this.journal = new SQLiteIdempotencyStore(storage);
  }

  /**
   * Reserves the original command in the Ticket idempotency journal.
   * @param input - Original owner-scoped command and its request hash.
   * @returns The hash bound to the original command key.
   */
  public async reserve(
    input: Parameters<LeaseAccessIdempotency["reserve"]>[0],
  ) {
    const { row } = await this.journal.reserve(input);
    return {
      requestHash: typeof row.request_hash === "string" ? row.request_hash : "",
    };
  }

  /**
   * Commits the safe receipt if the authorized grant remains valid under the write lock.
   * @param input - Scoped request and approved Lease and endpoint identity.
   * @returns Whether the original authorized grant was confirmed.
   */
  public async confirm(input: LeaseAccessConfirmation): Promise<boolean> {
    const completion = this.journal.completionStatement(input);
    const endpoint: LeaseAccessConfirmation["endpoint"] = input.endpoint;
    try {
      await this.storage.batchTransaction([
        {
          ...completion,
          sql: `${completion.sql}
            AND ? > max(?,${sqliteCurrentTimeMs})
            AND EXISTS(
              SELECT 1 FROM tickets t
              JOIN leases l ON l.ticket_id=t.id
              JOIN allocations a ON a.id=l.allocation_id AND a.generation=l.generation
              WHERE t.id=idempotency_keys.ticket_id AND t.consumer_id=idempotency_keys.consumer_id
                AND l.id=? AND l.version=? AND l.generation=?
                AND t.phase='ready' AND l.state='active' AND l.claimed_at_ms IS NOT NULL
                AND a.desired_state='present' AND a.observed_state='running'
                AND l.expires_at_ms>=? AND COALESCE(${delegatedAuthorityUntilSql("t.id")},l.expires_at_ms)>=?
                AND a.access_secret_ref IS ?
                AND (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o
                     WHERE o.allocation_id=a.id AND o.kind='allocation.provision'
                     ORDER BY o.created_at_ms DESC LIMIT 1)=?
                AND (?=0 OR (
                  json_extract(a.actual_resources_json,'$.receipt.access.host') IS ?
                  AND json_extract(a.actual_resources_json,'$.receipt.access.port') IS ?
                  AND json_extract(a.actual_resources_json,'$.receipt.access.username') IS ?
                  AND json_extract(a.actual_resources_json,'$.receipt.access.hostKeyFingerprint') IS ?
                ))
                AND NOT EXISTS(SELECT 1 FROM profile_grant_revocations r
                               WHERE r.network_profile_revision_id=t.network_profile_revision_id)
                AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r
                               ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)
            )`,
          params: [
            ...(completion.params ?? []),
            input.authorizedUntilMs,
            input.confirmedAtMs,
            input.leaseId,
            input.leaseVersion,
            input.generation,
            input.authorizedUntilMs,
            input.authorizedUntilMs,
            input.accessSecretRef,
            input.executionMode,
            endpoint === null ? 0 : 1,
            endpoint?.host ?? null,
            endpoint?.port ?? null,
            endpoint?.username ?? null,
            endpoint?.hostKeyFingerprint ?? null,
          ],
          expectChanges: 1,
        },
      ]);
      return true;
    } catch (error) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        return false;
      throw error;
    }
  }
}
