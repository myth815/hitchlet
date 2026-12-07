import { randomUUID } from "node:crypto";
import {
  CredentialListSchema,
  CredentialReceiptSchema,
} from "@hitchlet/contracts/admin";
import {
  IdentityFailure,
  prepareCredentialRotation,
  type BearerCredentialDraft,
  type CredentialRecord,
  type IdentityCredentialStore,
} from "@hitchlet/identity";
import type { Storage } from "../../persistence/index.js";
import { json } from "@hitchlet/sqlite/read-projection";
import { sqliteCurrentTimeMs } from "@hitchlet/sqlite/execution";

interface IdentityRow {
  readonly id: string;
  readonly consumer_id: string;
  readonly scopes_json?: string | null;
  readonly csrf_token_hash?: string | null;
  readonly role: string;
  readonly status: string;
}

/** SQLite adapter for persisted bearer credentials and browser sessions. */
export class SQLiteIdentityStore implements IdentityCredentialStore {
  /** SQLite worker used by the identity adapter. */
  private readonly db: Storage;
  /** Clock used to update bearer usage and expire sessions. */
  private readonly now: () => number;

  /**
   * Creates the SQLite identity adapter.
   * @param db - Database worker used by the Hitchlet installation.
   * @param now - Current time source for credential activity.
   */
  public constructor(db: Storage, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  /**
   * Resolves a live bearer credential and updates its last-used timestamp.
   * @param prefix - Public token prefix stored alongside its digest.
   * @param hash - SHA-256 digest of the submitted bearer token.
   * @returns Credential data, or undefined when no live record matches.
   */
  public async bearer(
    prefix: string,
    hash: string,
  ): Promise<CredentialRecord | undefined> {
    const row: IdentityRow | undefined = await this.db.get<IdentityRow>(
      `SELECT cc.id,cc.consumer_id,cc.scopes_json,c.role,c.status FROM consumer_credentials cc
            JOIN consumers c ON c.id=cc.consumer_id WHERE cc.token_prefix=? AND cc.token_hash=? AND cc.revoked_at_ms IS NULL
            AND (cc.expires_at_ms IS NULL OR cc.expires_at_ms>?)`,
      [prefix, hash, this.now()],
    );
    if (!row) {
      return undefined;
    }
    await this.db.run(
      "UPDATE consumer_credentials SET last_used_at_ms=? WHERE id=?",
      [this.now(), row.id],
    );
    return credential(row);
  }

  /**
   * Resolves an unrevoked session whose source credential remains live.
   * @param tokenHash - SHA-256 digest of the submitted session cookie.
   * @returns Credential data, or undefined when no live session matches.
   */
  public async session(
    tokenHash: string,
  ): Promise<CredentialRecord | undefined> {
    const row: IdentityRow | undefined = await this.db.get<IdentityRow>(
      `SELECT s.id,s.consumer_id,s.csrf_token_hash,cc.scopes_json,c.role,c.status FROM gui_sessions s JOIN consumers c ON c.id=s.consumer_id
            JOIN consumer_credentials cc ON cc.id=s.source_credential_id AND cc.consumer_id=s.consumer_id AND cc.revoked_at_ms IS NULL
            AND (cc.expires_at_ms IS NULL OR cc.expires_at_ms>?)
            WHERE s.token_hash=? AND s.revoked_at_ms IS NULL AND s.expires_at_ms>?`,
      [this.now(), tokenHash, this.now()],
    );
    return row ? credential(row) : undefined;
  }

  /**
   * Persists a browser session and its source credential.
   * @param input - Session identity, hashes, and expiration times.
   * @returns Resolves after the session row has been written.
   */
  public async createSession(
    input: Parameters<IdentityCredentialStore["createSession"]>[0],
  ): Promise<void> {
    const written = await this.db.run(
      `INSERT INTO gui_sessions(id,consumer_id,token_hash,csrf_token_hash,created_at_ms,expires_at_ms,source_credential_id)
        SELECT ?,cc.consumer_id,?,?,?,?,cc.id FROM consumer_credentials cc
        WHERE cc.id=? AND cc.consumer_id=? AND cc.revoked_at_ms IS NULL
          AND (cc.expires_at_ms IS NULL OR cc.expires_at_ms>max(?, ${sqliteCurrentTimeMs}))`,
      [
        input.id,
        input.tokenHash,
        input.csrfHash,
        input.now,
        input.expires,
        input.sourceCredentialId,
        input.consumerId,
        input.now,
      ],
    );
    if (written.changes !== 1n) throw new IdentityFailure("unauthenticated");
  }

  /**
   * Revokes an active browser session.
   * @param tokenHash - SHA-256 digest of the session cookie.
   * @param now - Revocation timestamp in milliseconds.
   * @returns Resolves after the session update has completed.
   */
  public async revokeSession(tokenHash: string, now: number): Promise<void> {
    await this.db.run(
      "UPDATE gui_sessions SET revoked_at_ms=? WHERE token_hash=? AND revoked_at_ms IS NULL",
      [now, tokenHash],
    );
  }
  /**
   * Lists redacted credential records for administrative recovery.
   * @param consumerId - Optional consumer owning the listed credentials.
   * @returns Ordered credential metadata.
   */
  public async credentials(consumerId?: string) {
    const rows = await this.db.all<{
      id: string;
      consumer_id: string;
      name: string;
      token_prefix: string;
      created_at_ms: bigint;
      expires_at_ms: bigint | null;
      last_used_at_ms: bigint | null;
      revoked_at_ms: bigint | null;
    }>(
      "SELECT cc.id,cc.consumer_id,c.name,cc.token_prefix,cc.created_at_ms,cc.expires_at_ms,cc.last_used_at_ms,cc.revoked_at_ms FROM consumer_credentials cc JOIN consumers c ON c.id=cc.consumer_id WHERE (? IS NULL OR cc.consumer_id=?) ORDER BY cc.created_at_ms DESC,cc.id LIMIT 200",
      [consumerId ?? null, consumerId ?? null],
    );
    return CredentialListSchema.parse(
      rows.map((r) => ({
        credentialId: r.id,
        consumerId: r.consumer_id,
        consumerName: r.name,
        tokenPrefix: r.token_prefix,
        status:
          r.revoked_at_ms !== null
            ? "revoked"
            : r.expires_at_ms !== null && Number(r.expires_at_ms) <= this.now()
              ? "expired"
              : "active",
        createdAtMs: Number(r.created_at_ms),
        expiresAtMs: r.expires_at_ms === null ? null : Number(r.expires_at_ms),
        lastUsedAtMs:
          r.last_used_at_ms === null ? null : Number(r.last_used_at_ms),
      })),
    );
  }

  /**
   * Rotates the selected bearer and revokes its browser sessions in one batch.
   * @param consumerId - Active consumer that owns the bearer.
   * @param credentialId - Source bearer to rotate.
   * @param actor - Administrator performing the rotation.
   * @param requestId - Original administrative request identity.
   * @returns The one-time secret for the committed replacement.
   */
  public async rotateCredential(
    consumerId: string,
    credentialId: string,
    actor: string = consumerId,
    requestId: string = randomUUID(),
  ): Promise<ReturnType<typeof CredentialReceiptSchema.parse>> {
    const source = await this.db.get<{ role: string; scopes_json: string }>(
      "SELECT c.role,cc.scopes_json FROM consumer_credentials cc JOIN consumers c ON c.id=cc.consumer_id WHERE cc.id=? AND cc.consumer_id=? AND c.status='active'",
      [credentialId, consumerId],
    );
    if (!source) throw new RangeError("Current credential not found");
    const replacement: BearerCredentialDraft = prepareCredentialRotation(
      source.role,
      JSON.parse(source.scopes_json) as unknown,
    );
    const now: number = this.now();
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE consumer_credentials SET revoked_at_ms=COALESCE(revoked_at_ms,?)
          WHERE id=? AND consumer_id=? AND scopes_json=?
            AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=consumer_credentials.consumer_id AND c.role=? AND c.status='active')
            AND (revoked_at_ms IS NULL OR NOT EXISTS(
              SELECT 1 FROM consumer_credentials active
              WHERE active.consumer_id=consumer_credentials.consumer_id AND active.revoked_at_ms IS NULL
                AND (active.expires_at_ms IS NULL OR active.expires_at_ms>max(?, ${sqliteCurrentTimeMs}))
            ))`,
        params: [
          now,
          credentialId,
          consumerId,
          source.scopes_json,
          source.role,
          now,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE gui_sessions SET revoked_at_ms=? WHERE source_credential_id=? AND revoked_at_ms IS NULL",
        params: [now, credentialId],
      },
      {
        kind: "run",
        sql: "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
        params: [
          replacement.id,
          consumerId,
          replacement.prefix,
          replacement.hash,
          JSON.stringify(replacement.scopes),
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'credential.rotated','consumer',?,?,?,?)",
        params: [
          actor,
          consumerId,
          requestId,
          now,
          JSON.stringify({
            oldCredentialId: credentialId,
            newCredentialId: replacement.id,
          }),
        ],
      },
    ]);
    return {
      credentialId: replacement.id,
      token: replacement.token,
      consumerId,
    };
  }
}

/**
 * Maps persisted SQLite columns into identity-owned field names.
 * @param row - Credential or session row from SQLite.
 * @returns Database-independent identity record.
 */
function credential(row: IdentityRow): CredentialRecord {
  const scopes: unknown = json(row.scopes_json);
  return {
    principalId: row.id,
    consumerId: row.consumer_id,
    role: row.role,
    status: row.status,
    ...(Array.isArray(scopes) &&
    scopes.every((scope: unknown) => typeof scope === "string")
      ? { scopes }
      : {}),
    ...(row.csrf_token_hash === undefined || row.csrf_token_hash === null
      ? {}
      : { csrfTokenHash: row.csrf_token_hash }),
  };
}
