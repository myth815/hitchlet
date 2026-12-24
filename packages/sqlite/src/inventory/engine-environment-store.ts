import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  EngineEnvironmentReceiptSchema,
  EngineEnvironmentRequestSchema,
  type EngineEnvironmentReceipt,
  type EngineEnvironmentRequest,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { canonicalJson } from "@hitchlet/contracts/internal";
import type {
  EngineEnvironmentEntry,
  EngineEnvironmentStore,
  EngineEnvironmentTarget,
} from "@hitchlet/inventory";
import type { Storage } from "../index.js";

const intentSchema = z.object({
  actor: z.string(),
  request: EngineEnvironmentRequestSchema,
  ticketKey: z.string(),
  retryEngine: z.boolean(),
  provider: z.enum(["docker", "hyperv", "tart"]).optional(),
});

interface Row {
  readonly intent_json: string;
  readonly result_json: string;
  readonly request_hash: string;
}

function entry(row: Row): EngineEnvironmentEntry {
  return {
    intent: intentSchema.parse(JSON.parse(row.intent_json)),
    receipt: EngineEnvironmentReceiptSchema.parse(JSON.parse(row.result_json)),
  };
}

function ticketKey(): string {
  return "host-environment:" + randomUUID();
}

const operation = "kind IN('host_container_create','host_vm_create')";

/** Stores the host-scoped operation and its original Ticket submission in the common ledger. */
export class SQLiteEngineEnvironmentStore implements EngineEnvironmentStore {
  constructor(private readonly db: Storage) {}

  async get(
    actor: string,
    machineId: string,
    id: string,
  ): Promise<EngineEnvironmentReceipt | undefined> {
    const row = await this.row(id);
    if (!row) return undefined;
    const saved = entry(row);
    if (saved.receipt.machineId !== machineId || saved.intent.actor !== actor)
      throw new ApplicationError("not_found");
    return saved.receipt;
  }

  async list(
    actor: string,
    machineId: string,
  ): Promise<readonly EngineEnvironmentReceipt[]> {
    const rows = await this.db.all<{ result_json: string }>(
      `SELECT result_json FROM operations WHERE ${operation} AND machine_id=?
       AND json_extract(intent_json,'$.actor')=? ORDER BY created_at_ms DESC,id DESC LIMIT 20`,
      [machineId, actor],
    );
    return rows.map(({ result_json }) =>
      EngineEnvironmentReceiptSchema.parse(JSON.parse(result_json)),
    );
  }

  async create(
    actor: string,
    machineId: string,
    id: string,
    request: EngineEnvironmentRequest,
    now: number,
  ): Promise<EngineEnvironmentReceipt> {
    const receipt: EngineEnvironmentReceipt = {
      id,
      machineId,
      clientRef: request.clientRef ?? null,
      phase: "waiting_for_engine",
      nodeId: null,
      ticketId: null,
      issue: null,
    };
    const hash = createHash("sha256")
      .update(canonicalJson({ actor, machineId, request }))
      .digest("hex");
    const intent: EngineEnvironmentEntry["intent"] = {
      actor,
      request,
      ticketKey: ticketKey(),
      retryEngine: true,
    };
    await this.db.run(
      `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,
        request_hash,intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms)
       SELECT ?,m.id,m.machine_epoch,i.controller_epoch,?,'create-environment',?,?,?,?,?,?,?
       FROM machines m JOIN installations i ON i.singleton=1
       JOIN host_enrollments e ON e.machine_id=m.id
       WHERE m.id=? AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
       ON CONFLICT DO NOTHING`,
      [
        id,
        request.kind === "vm" ? "host_vm_create" : "host_container_create",
        "host-environment:" + id,
        hash,
        JSON.stringify(intent),
        JSON.stringify(receipt),
        now,
        now,
        now,
        machineId,
      ],
    );
    const row = await this.row(id);
    if (!row) throw new ApplicationError("not_found");
    const saved = entry(row);
    if (saved.intent.actor !== actor || saved.receipt.machineId !== machineId)
      throw new ApplicationError("not_found");
    if (row.request_hash !== hash)
      throw new ApplicationError("idempotency_key_reused");
    return saved.receipt;
  }

  async retry(
    actor: string,
    machineId: string,
    id: string,
    now: number,
  ): Promise<EngineEnvironmentReceipt> {
    const row = await this.row(id);
    if (!row) throw new ApplicationError("not_found");
    const saved = entry(row);
    const { receipt, intent } = saved;
    if (receipt.machineId !== machineId || intent.actor !== actor)
      throw new ApplicationError("not_found");
    if (receipt.phase !== "failed") return receipt;
    const next: EngineEnvironmentReceipt = {
      ...receipt,
      phase: receipt.nodeId
        ? "waiting_for_qualification"
        : "waiting_for_engine",
      issue: null,
    };
    await this.db.run(
      `UPDATE operations SET state='planned',intent_json=?,result_json=?,
        next_check_at_ms=?,updated_at_ms=?,version=version+1
        WHERE id=? AND ${operation} AND state='failed' AND result_json=? AND intent_json=?`,
      [
        JSON.stringify({ ...intent, retryEngine: true }),
        JSON.stringify(next),
        now,
        now,
        id,
        row.result_json,
        row.intent_json,
      ],
    );
    return (await this.get(actor, machineId, id)) ?? next;
  }

  async due(now: number): Promise<readonly string[]> {
    const ids = await this.db.all<{ id: string }>(
      `SELECT o.id FROM operations o JOIN installations i ON i.singleton=1
       WHERE o.${operation} AND o.next_check_at_ms<=? AND
        (o.state='planned' OR (o.state='running' AND
         (o.locked_until_ms<=? OR o.controller_epoch<i.controller_epoch)))
       ORDER BY o.next_check_at_ms,o.created_at_ms,o.id LIMIT 25`,
      [now, now],
    );
    return ids.map(({ id }) => id);
  }

  async claim(
    id: string,
    owner: string,
    now: number,
  ): Promise<EngineEnvironmentEntry | undefined> {
    const row = await this.db.get<Row>(
      `UPDATE operations SET state='running',owner_token=?,locked_until_ms=?,
        controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
       WHERE id=? AND ${operation} AND next_check_at_ms<=? AND
        (state='planned' OR (state='running' AND
         (locked_until_ms<=? OR controller_epoch<(SELECT controller_epoch FROM installations WHERE singleton=1))))
       RETURNING intent_json,result_json,request_hash`,
      [owner, now + 60_000, id, now, now],
    );
    return row ? entry(row) : undefined;
  }

  target(
    actor: string,
    machineId: string,
    nodeId: string | null,
    provider: "docker" | "tart" | "hyperv",
  ): Promise<EngineEnvironmentTarget | undefined> {
    return this.db
      .get<{
        machineAdmission: string;
        nodeAdmission: string | null;
      }>(
        `SELECT m.admission AS machineAdmission,n.admission AS nodeAdmission
       FROM host_enrollments e JOIN machines m ON m.id=e.machine_id
       JOIN consumers a ON a.id=?
       LEFT JOIN nodes n ON n.id=? AND n.machine_id=m.id AND n.backend_kind=?
       WHERE m.id=? AND e.host_identity IS NOT NULL AND a.status='active' AND a.role='admin'
        AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=m.id)
        AND (? IS NULL OR (n.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM operations o
          WHERE o.dedup_key='engine-retirement:'||n.id)))`,
        [actor, nodeId, provider, machineId, nodeId],
      )
      .then((row) =>
        row
          ? {
              machineAdmission: targetAdmission(row.machineAdmission),
              nodeAdmission:
                row.nodeAdmission === null
                  ? null
                  : targetAdmission(row.nodeAdmission),
            }
          : undefined,
      );
  }

  async finish(
    saved: EngineEnvironmentEntry,
    owner: string,
    now: number,
    delay: number,
  ): Promise<void> {
    const { intent, receipt } = saved;
    const state =
      receipt.phase === "ticket_submitted"
        ? "succeeded"
        : receipt.phase === "failed"
          ? "failed"
          : "planned";
    await this.db.run(
      `UPDATE operations SET state=?,result_json=?,intent_json=?,owner_token=NULL,locked_until_ms=NULL,
       version=version+1,next_check_at_ms=?,updated_at_ms=?
       WHERE id=? AND ${operation} AND owner_token=?
        AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
      [
        state,
        JSON.stringify(receipt),
        JSON.stringify(intent),
        now + delay,
        now,
        receipt.id,
        owner,
      ],
    );
  }

  private row(id: string) {
    return this.db.get<Row>(
      `SELECT intent_json,result_json,request_hash FROM operations WHERE id=? AND ${operation}`,
      [id],
    );
  }
}

function targetAdmission(
  value: unknown,
): EngineEnvironmentTarget["machineAdmission"] {
  if (value === "enabled" || value === "draining" || value === "disabled") {
    return value;
  }
  throw new TypeError("Invalid engine environment admission state");
}
