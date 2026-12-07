import { createHash } from "node:crypto";
import {
  ConsoleCredentialIntentSchema,
  type ConsoleCredentialCleanupEvidence,
  type ConsoleCredentialIdempotencyPort,
  type ConsoleCredentialIntent,
  type ConsoleCredentialIntentPort,
} from "@hitchlet/access";
import {
  delegatedAuthorityUntilSql,
  SQLiteIdempotencyStore,
} from "@hitchlet/sqlite/tickets";
import { sqliteCurrentTimeMs } from "@hitchlet/sqlite/execution";
import type { Storage } from "../../persistence/index.js";
export const CONSOLE_CREDENTIAL_SCOPE = "tickets.console.credentials.intent";
export { type ConsoleCredentialIntent } from "@hitchlet/access";

/** Maps the SQLite idempotency row to the Access domain port. */
export class SQLiteConsoleCredentialIdempotencyStore
  implements ConsoleCredentialIdempotencyPort
{
  private readonly store: SQLiteIdempotencyStore;

  constructor(db: Storage) {
    this.store = new SQLiteIdempotencyStore(db);
  }

  async reserve(input: {
    consumerId: string;
    scope: string;
    key: string;
    hash: string;
    ticketId: string;
    now: number;
  }): Promise<{ requestHash: string }> {
    const result = await this.store.reserve(input);
    return {
      requestHash:
        typeof result.row.request_hash === "string"
          ? result.row.request_hash
          : "",
    };
  }
}

export class ConsoleCredentialStore implements ConsoleCredentialIntentPort {
  constructor(private readonly db: Storage) {}
  async get(owner: string, ticket: string, generation: number) {
    const row = await this.db.get<{ safe_response_json: string | null }>(
      `SELECT safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=?`,
      [owner, CONSOLE_CREDENTIAL_SCOPE, `${ticket}:${generation}`],
    );
    return row
      ? ConsoleCredentialIntentSchema.parse(JSON.parse(row.safe_response_json!))
      : undefined;
  }
  async reserve(
    owner: string,
    ticket: string,
    value: ConsoleCredentialIntent,
    now: number,
  ) {
    await this.db.run(
      `INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,ticket_id,safe_response_json,created_at_ms,retain_until_ms)
 SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
 WHERE t.id=? AND t.consumer_id=? AND t.phase='ready' AND l.state='active' AND l.claimed_at_ms IS NOT NULL AND l.expires_at_ms>max(?, ${sqliteCurrentTimeMs})
 AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>max(?, ${sqliteCurrentTimeMs})
 AND a.id=? AND a.generation=? AND l.generation=a.generation AND a.desired_state='present' AND a.observed_state='running')
 ON CONFLICT(consumer_id,route_scope,idempotency_key) DO NOTHING`,
      [
        owner,
        CONSOLE_CREDENTIAL_SCOPE,
        `${ticket}:${value.generation}`,
        createHash("sha256")
          .update(
            JSON.stringify({
              allocationId: value.allocationId,
              generation: value.generation,
            }),
          )
          .digest("hex"),
        ticket,
        JSON.stringify(ConsoleCredentialIntentSchema.parse(value)),
        now,
        now + 180 * 86400000,
        ticket,
        owner,
        now,
        now,
        value.allocationId,
        value.generation,
      ],
    );
    const result = await this.get(owner, ticket, value.generation);
    if (!result)
      throw Error("Console credential lease changed before reservation");
    return result;
  }
  async update(
    owner: string,
    ticket: string,
    before: ConsoleCredentialIntent,
    after: ConsoleCredentialIntent,
  ) {
    const result = await this.db.run(
      `UPDATE idempotency_keys SET safe_response_json=? WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND safe_response_json=?`,
      [
        JSON.stringify(ConsoleCredentialIntentSchema.parse(after)),
        owner,
        CONSOLE_CREDENTIAL_SCOPE,
        `${ticket}:${before.generation}`,
        JSON.stringify(before),
      ],
    );
    if (Number(result.changes) !== 1)
      throw Error("Console credential intent changed");
    return after;
  }
  async cleanupEvidence(
    owner: string,
    ticket: string,
    intent: ConsoleCredentialIntent,
  ): Promise<ConsoleCredentialCleanupEvidence | undefined> {
    const row = await this.db.get<{
      ticket_phase: string;
      ticket_cleanup_status: string;
      allocation_cleanup_status: string;
      desired_state: string;
      observed_state: string;
      owned_resource_count: number;
      unreleased_claim_count: number;
    }>(
      `SELECT t.phase AS ticket_phase,t.cleanup_status AS ticket_cleanup_status,
        a.cleanup_status AS allocation_cleanup_status,a.desired_state,a.observed_state,
        (SELECT count(*) FROM managed_resources r WHERE r.allocation_id=a.id AND r.ownership='owned' AND r.observed_state<>'absent') AS owned_resource_count,
        (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'released') AS unreleased_claim_count
       FROM tickets t JOIN allocations a ON a.ticket_id=t.id
       WHERE t.id=? AND t.consumer_id=? AND a.id=? AND a.generation=?`,
      [ticket, owner, intent.allocationId, intent.generation],
    );
    if (!row) return undefined;
    return {
      ticketReleased: row.ticket_phase === "released",
      ticketCleanupComplete: row.ticket_cleanup_status === "complete",
      allocationCleanupComplete: row.allocation_cleanup_status === "complete",
      allocationDesiredAbsent: row.desired_state === "absent",
      allocationObservedAbsent: row.observed_state === "absent",
      ownedResourcesAbsent: Number(row.owned_resource_count) === 0,
      capacityClaimsReleased: Number(row.unreleased_claim_count) === 0,
    };
  }
  async pendingCleanup() {
    const rows = await this.db.all<{
      consumer_id: string;
      ticket_id: string;
      safe_response_json: string;
    }>(
      `SELECT i.consumer_id,i.ticket_id,i.safe_response_json FROM idempotency_keys i JOIN tickets t ON t.id=i.ticket_id WHERE i.route_scope=? AND t.phase='released' AND json_extract(i.safe_response_json,'$.state')<>'destroyed' LIMIT 100`,
      [CONSOLE_CREDENTIAL_SCOPE],
    );
    return rows.map((row) => ({
      owner: row.consumer_id,
      ticket: row.ticket_id,
      intent: ConsoleCredentialIntentSchema.parse(
        JSON.parse(row.safe_response_json),
      ),
    }));
  }
}
