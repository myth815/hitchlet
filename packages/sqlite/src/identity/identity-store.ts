import {
  IdentityFailure,
  type CredentialRecord,
  type IdentityCredentialStore,
} from "@hitchlet/identity";
import type { Storage } from "../index.js";

interface IdentityRow {
  readonly id: string;
  readonly consumer_id: string;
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

  /** Returns the current account for a mapped service Consumer. */
  public async bearer(
    consumerId: string,
  ): Promise<CredentialRecord | undefined> {
    const row = await this.db.get<IdentityRow>(
      "SELECT id, id AS consumer_id, role, status FROM consumers WHERE id=? AND kind IN ('service','agent')",
      [consumerId],
    );
    return row ? credential(row) : undefined;
  }

  /** Reads a live OIDC-established session with the Consumer's current role. */
  public async session(
    tokenHash: string,
  ): Promise<CredentialRecord | undefined> {
    const row = await this.db.get<IdentityRow>(
      `SELECT s.id,s.consumer_id,s.csrf_token_hash,c.role,c.status
        FROM gui_sessions s JOIN consumers c ON c.id=s.consumer_id
        WHERE s.token_hash=? AND s.source_credential_id IS NULL
          AND c.kind='human' AND s.revoked_at_ms IS NULL AND s.expires_at_ms>?`,
      [tokenHash, this.now()],
    );
    return row ? credential(row) : undefined;
  }

  /** Establishes a local session for a mapped human Consumer. */
  public async createSession(
    input: Parameters<IdentityCredentialStore["createSession"]>[0],
  ): Promise<void> {
    const written = await this.db.run(
      `INSERT INTO gui_sessions(id,consumer_id,token_hash,csrf_token_hash,created_at_ms,expires_at_ms)
        SELECT ?,id,?,?,?,? FROM consumers WHERE id=? AND kind='human'`,
      [
        input.id,
        input.tokenHash,
        input.csrfHash,
        input.now,
        input.expires,
        input.consumerId,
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
}

/**
 * Maps persisted SQLite columns into identity-owned field names.
 * @param row - Credential or session row from SQLite.
 * @returns Database-independent identity record.
 */
function credential(row: IdentityRow): CredentialRecord {
  return {
    principalId: row.id,
    consumerId: row.consumer_id,
    role: row.role,
    status: row.status,
    ...(row.csrf_token_hash === undefined || row.csrf_token_hash === null
      ? {}
      : { csrfTokenHash: row.csrf_token_hash }),
  };
}
