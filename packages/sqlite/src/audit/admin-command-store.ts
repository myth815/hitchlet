import { createHash } from "node:crypto";
import type { Storage } from "../index.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { AdminCommandReview } from "@hitchlet/contracts/admin";
import { canonicalJson } from "../admin-row-values.js";
import {
  decideCommandReplay,
  managementCommandReceipt,
  managementReviewDetails,
  type AdminCommandPreparation,
  type AdminCommandStore,
  type ManagementCommandReceipt,
} from "@hitchlet/audit";
type Row = Record<string, string | number | bigint | null>;
const receiptProjection =
  "i.idempotency_key,i.route_scope,i.response_status,i.safe_response_json IS NULL AS unknown,i.created_at_ms,(SELECT max(a.occurred_at_ms) FROM audit_entries a WHERE a.actor_id=i.consumer_id AND a.action='management.command.reviewed' AND a.target_id=i.idempotency_key AND json_extract(a.safe_details_json,'$.path')=substr(i.route_scope,7)) AS reviewed_at_ms";
const receipt = (row: Row) =>
  managementCommandReceipt({
    key: String(row.idempotency_key),
    path: String(row.route_scope).slice(6),
    responseAvailable: row.unknown === 0 || row.unknown === 0n,
    responseStatus:
      row.response_status === null ? null : Number(row.response_status),
    createdAtMs: Number(row.created_at_ms),
    reviewedAtMs:
      row.reviewed_at_ms === null ? null : Number(row.reviewed_at_ms),
  });
/** Optional journal for management clients using Idempotency-Key. A crash before completion remains unknown and can never execute twice. */
export class SQLiteAdminCommandStore implements AdminCommandStore {
  constructor(
    private readonly db: Storage,
    private readonly now = Date.now,
  ) {}
  async prepare(
    consumerId: string,
    key: string,
    path: string,
    body: unknown,
  ): Promise<AdminCommandPreparation> {
    if (!key || key.length > 200)
      throw new RangeError("Invalid Idempotency-Key");
    const hash = createHash("sha256")
        .update(canonicalJson({ path, body }))
        .digest("hex"),
      scope = `admin:${path}`;
    const result = await this.db.run(
      "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,created_at_ms,retain_until_ms) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      [consumerId, scope, key, hash, this.now(), this.now() + 180 * 86400000],
    );
    const row = await this.db.get<Row>(
      "SELECT request_hash,safe_response_json,response_status FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=?",
      [consumerId, scope, key],
    );
    const response = row?.safe_response_json;
    const decision = decideCommandReplay(
      hash,
      {
        requestHash: String(row?.request_hash ?? ""),
        responseAvailable: typeof response === "string",
      },
      result.changes === 1n,
    );
    if (decision.kind === "conflict") throw new ApplicationError("conflict");
    if (decision.kind === "execute") return { fresh: true as const };
    if (decision.kind === "unknown" || typeof response !== "string")
      throw new ApplicationError("management_result_unknown");
    return {
      fresh: false as const,
      status: Number(row?.response_status ?? null),
      body: JSON.parse(response) as unknown,
    };
  }
  async complete(
    consumerId: string,
    key: string,
    path: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    // A server/storage failure cannot certify absence of effects. Leave it unknown.
    if (status >= 500) return;
    await this.db.run(
      "UPDATE idempotency_keys SET safe_response_json=?,response_status=? WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND safe_response_json IS NULL",
      [JSON.stringify(body), status, consumerId, `admin:${path}`, key],
    );
  }
  async receipts(
    consumerId: string,
  ): Promise<readonly ManagementCommandReceipt[]> {
    const rows = await this.db.all<Row>(
      `SELECT ${receiptProjection} FROM idempotency_keys i WHERE i.consumer_id=? AND i.route_scope LIKE 'admin:%' ORDER BY i.created_at_ms DESC LIMIT 100`,
      [consumerId],
    );
    return rows.map(receipt);
  }
  private async receipt(consumerId: string, path: string, key: string) {
    const row = await this.db.get<Row>(
      `SELECT ${receiptProjection} FROM idempotency_keys i WHERE i.consumer_id=? AND i.route_scope=? AND i.idempotency_key=?`,
      [consumerId, `admin:${path}`, key],
    );
    if (!row) throw new ApplicationError("not_found");
    return receipt(row);
  }
  async review(
    consumerId: string,
    input: AdminCommandReview,
    requestId: string,
  ): Promise<ManagementCommandReceipt> {
    const row = await this.db.get<Row>(
      "SELECT 1 FROM idempotency_keys WHERE consumer_id=? AND route_scope=? AND idempotency_key=?",
      [consumerId, `admin:${input.path}`, input.key],
    );
    if (!row) throw new ApplicationError("not_found");
    const evidence = await this.db.get<Row>(
      "SELECT 1 WHERE EXISTS(SELECT 1 FROM operations WHERE id=?) OR EXISTS(SELECT 1 FROM tickets WHERE id=?) OR EXISTS(SELECT 1 FROM provider_connections WHERE id=?) OR EXISTS(SELECT 1 FROM image_versions WHERE id=?) OR EXISTS(SELECT 1 FROM nodes WHERE id=?) OR EXISTS(SELECT 1 FROM machines WHERE id=?) OR EXISTS(SELECT 1 FROM consumers WHERE id=?) OR EXISTS(SELECT 1 FROM network_profiles WHERE id=?) OR EXISTS(SELECT 1 FROM storage_profiles WHERE id=?) OR EXISTS(SELECT 1 FROM policies WHERE id=?)",
      Array(10).fill(input.evidenceTargetId) as string[],
    );
    if (!evidence)
      throw new RangeError(
        "Investigation must reference an existing original operation or resource, never assumed absence",
      );
    await this.db.run(
      "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'management.command.reviewed','management_command',?,?,?,?)",
      [
        consumerId,
        input.key,
        requestId,
        this.now(),
        JSON.stringify(managementReviewDetails(input)),
      ],
    );
    // Investigation does not resolve the unknown outcome, and is not limited to the recent-list window.
    return this.receipt(consumerId, input.path, input.key);
  }
}
