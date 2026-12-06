import type {
  CredentialRecord,
  IdentityCredentialStore,
} from "@hitchlet/identity";
import type { Storage } from "../../persistence/index.js";
import { json } from "../../persistence/read-projection.js";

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
      `SELECT s.id,s.consumer_id,s.csrf_token_hash,c.role,c.status FROM gui_sessions s JOIN consumers c ON c.id=s.consumer_id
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
    await this.db.run(
      "INSERT INTO gui_sessions(id,consumer_id,token_hash,csrf_token_hash,created_at_ms,expires_at_ms,source_credential_id) VALUES(?,?,?,?,?,?,?)",
      [
        input.id,
        input.consumerId,
        input.tokenHash,
        input.csrfHash,
        input.now,
        input.expires,
        input.sourceCredentialId,
      ],
    );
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
