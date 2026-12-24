import type { Storage } from "./index.js";
import type { Statement } from "./protocol.js";
type Row = Record<string, string | number | bigint | null>;
export interface IdempotencyRecord {
  readonly requestHash: string;
  readonly ticketId: string | null;
  readonly safeResponseJson: string | null;
}
type Completion = {
  readonly consumerId: string;
  readonly scope: string;
  readonly key: string;
  readonly hash: string;
  readonly status: number;
  readonly ticketId: string;
};
export class SQLiteIdempotencyStore {
  constructor(private readonly db: Storage) {}
  get(
    consumerId: string,
    scope: string,
    key: string,
  ): Promise<IdempotencyRecord | undefined> {
    return this.db
      .get<Row>(
        "SELECT request_hash,ticket_id,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=?",
        [consumerId, scope, key],
      )
      .then((row) => (row === undefined ? undefined : record(row)));
  }
  async reserve(input: {
    consumerId: string;
    scope: string;
    key: string;
    hash: string;
    ticketId: string;
    now: number;
  }): Promise<{ created: boolean; record: IdempotencyRecord }> {
    const result = await this.db.run(
      `INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,ticket_id,created_at_ms,retain_until_ms)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(consumer_id,route_scope,idempotency_key) DO NOTHING`,
      [
        input.consumerId,
        input.scope,
        input.key,
        input.hash,
        input.ticketId,
        input.now,
        input.now + 180 * 86400000,
      ],
    );
    const row = await this.db.get<Row>(
      "SELECT request_hash,ticket_id,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=?",
      [input.consumerId, input.scope, input.key],
    );
    if (!row) throw new Error("Idempotency record unavailable");
    return { created: result.changes === 1n, record: record(row) };
  }
  async finish(input: Completion): Promise<void> {
    const statement = this.completionStatement(input);
    await this.db.run(statement.sql, statement.params);
  }
  /** Builds the existing completion write for a transaction with a resource fence. */
  completionStatement(input: Completion): Extract<Statement, { kind: "run" }> {
    return {
      kind: "run",
      sql: "UPDATE idempotency_keys SET response_status=?,safe_response_json=? WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND request_hash=? AND ticket_id=?",
      params: [
        input.status,
        JSON.stringify({ ticketId: input.ticketId }),
        input.consumerId,
        input.scope,
        input.key,
        input.hash,
        input.ticketId,
      ],
    };
  }
  async remove(
    consumerId: string,
    scope: string,
    key: string,
    hash: string,
  ): Promise<void> {
    await this.db.run(
      "DELETE FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND request_hash=? AND safe_response_json IS NULL",
      [consumerId, scope, key, hash],
    );
  }
}

function record(row: Row): IdempotencyRecord {
  return {
    requestHash: String(row.request_hash),
    ticketId: typeof row.ticket_id === "string" ? row.ticket_id : null,
    safeResponseJson:
      typeof row.safe_response_json === "string"
        ? row.safe_response_json
        : null,
  };
}
