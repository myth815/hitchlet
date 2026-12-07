import { createHash } from "node:crypto";
import { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import type { TicketPhase } from "@hitchlet/tickets";
import {
  TicketWriteConflict,
  type AllocatedTicketEnd,
  type IdempotencyCompletionRef,
  type QueuedTicketEnd,
  type TicketEndTarget,
  type TicketOperatorScope,
  type TicketRevocationOperator,
  type TicketRevocationTarget,
  type TicketTerminationStore,
} from "@hitchlet/tickets/termination";
import { StorageError, type Storage } from "../index.js";
import type { SqlValue, Statement } from "../protocol.js";

type Row = Record<string, SqlValue>;

/** Projects the Ticket boundary and retains the original SQLite write transactions. */
export class SQLiteTicketTerminationStore implements TicketTerminationStore {
  public constructor(private readonly storage: Storage) {}

  public async cancelTarget(
    ticketId: string,
    consumerId: string,
  ): Promise<TicketEndTarget | undefined> {
    const row = await this.storage.get<Row>(
      "SELECT t.phase,t.version,t.consumer_id,a.generation,(l.claimed_at_ms IS NOT NULL) AS first_use_confirmed FROM tickets t LEFT JOIN allocations a ON a.ticket_id=t.id LEFT JOIN leases l ON l.ticket_id=t.id WHERE t.id=? AND t.consumer_id=?",
      [ticketId, consumerId],
    );
    return row === undefined ? undefined : endTarget(row);
  }

  public async revokeTarget(
    ticketId: string,
  ): Promise<TicketRevocationTarget | undefined> {
    const row = await this.storage.get<Row>(
      "SELECT t.phase,t.version,t.consumer_id,t.request_json,i.image_id,a.generation,a.node_id,a.machine_id,(l.claimed_at_ms IS NOT NULL) AS first_use_confirmed FROM tickets t JOIN image_versions i ON i.id=t.image_version_id LEFT JOIN allocations a ON a.ticket_id=t.id LEFT JOIN leases l ON l.ticket_id=t.id WHERE t.id=?",
      [ticketId],
    );
    if (row === undefined) return undefined;
    const requestJson = row.request_json;
    return {
      ...endTarget(row),
      consumerId: String(row.consumer_id),
      imageId: String(row.image_id),
      nodeId: row.node_id === null ? null : String(row.node_id),
      machineId: row.machine_id === null ? null : String(row.machine_id),
      requestedNodeIds: readRequestedNodeIds.bind(undefined, requestJson),
    };
  }

  public async revocationOperator(
    operatorId: string,
  ): Promise<TicketRevocationOperator | undefined> {
    const row = await this.storage.get<Row>(
      "SELECT authorization_json,status FROM consumers WHERE id=?",
      [operatorId],
    );
    if (row?.status !== "active") return undefined;
    const scope = parseStoredJson(
      row.authorization_json,
      "operator authorization",
    );
    if (typeof scope !== "object" || scope === null || Array.isArray(scope))
      throw new Error("Expected a JSON object");
    const fields = scope as Record<string, unknown>;
    return {
      imageIds: toScope(fields.imageIds),
      nodeIds: toScope(fields.nodeIds),
    };
  }

  private async write(statements: readonly Statement[]): Promise<void> {
    try {
      await this.storage.batchTransaction(statements);
    } catch (error: unknown) {
      if (error instanceof StorageError && error.code === "STORAGE_CAS_FAILED")
        throw new TicketWriteConflict(error);
      throw error;
    }
  }
  public cancelQueued(input: QueuedTicketEnd): Promise<void> {
    return this.write(this.queuedTerminationStatements(input));
  }
  public queuedTerminationStatements(input: QueuedTicketEnd): Statement[] {
    return [
      {
        kind: "run",
        sql: "UPDATE tickets SET phase='released',terminal_reason=?,released_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND consumer_id=? AND phase='queued' AND version=?",
        params: [
          input.reason,
          input.now,
          input.now,
          input.ticketId,
          input.consumerId,
          input.version,
        ],
        expectChanges: 1,
      },
      ...(input.completion ? [completionStatement(input.completion, 200)] : []),
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) VALUES('ticket',?,?,'ticket.terminated',?,?,?)",
        params: [
          input.ticketId,
          input.version + 1,
          input.consumerId,
          input.now,
          JSON.stringify({ reason: input.reason }),
        ],
      },
      ...(input.audit
        ? [
            {
              kind: "run" as const,
              sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('controller',?,'ticket.revoke','ticket',?,?,?,?)",
              params: [
                input.audit.actorId,
                input.ticketId,
                input.audit.requestId,
                input.now,
                JSON.stringify({ reason: input.audit.reason }),
              ],
            },
          ]
        : []),
    ];
  }
  public cancelAllocated(input: AllocatedTicketEnd): Promise<void> {
    return this.write(this.allocatedTerminationStatements(input));
  }
  public allocatedTerminationStatements(
    input: AllocatedTicketEnd,
  ): Statement[] {
    return [
      {
        kind: "run",
        sql: `UPDATE tickets SET phase='releasing',terminal_reason=?,cleanup_status='pending',termination_requested_at_ms=?,version=version+1,updated_at_ms=?
        WHERE id=? AND consumer_id=? AND phase=? AND version=?
          AND (? IS NULL OR EXISTS(SELECT 1 FROM leases l WHERE l.ticket_id=tickets.id AND l.claimed_at_ms IS NOT NULL)=?)`,
        params: [
          input.reason,
          input.now,
          input.now,
          input.ticketId,
          input.consumerId,
          input.phase,
          input.version,
          input.expectedFirstUse === undefined
            ? null
            : Number(input.expectedFirstUse),
          input.expectedFirstUse === undefined
            ? null
            : Number(input.expectedFirstUse),
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET desired_state='absent',control_version=control_version+1,version=version+1,updated_at_ms=? WHERE ticket_id=? AND generation=? AND desired_state<>'absent' AND (?=0 OR generation=?)",
        params: [
          input.now,
          input.ticketId,
          input.generation ?? 1,
          input.expectedGeneration === undefined ? 0 : 1,
          input.expectedGeneration ?? 0,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE leases SET state='revoking',version=version+1,updated_at_ms=?,revoked_at_ms=NULL WHERE ticket_id=? AND state IN ('pending','active')",
        params: [input.now, input.ticketId],
      },
      {
        kind: "run",
        sql: "UPDATE lease_renewals SET state='cancelled',rejection_json=json_object('code','termination_requested'),version=version+1,updated_at_ms=? WHERE lease_id IN (SELECT id FROM leases WHERE ticket_id=?) AND state='pending'",
        params: [input.now, input.ticketId],
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='cancelled',version=version+1,updated_at_ms=? WHERE id IN (SELECT operation_id FROM lease_renewals WHERE lease_id IN (SELECT id FROM leases WHERE ticket_id=?) AND state='cancelled') AND kind='lease.renew' AND state='planned'",
        params: [input.now, input.ticketId],
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='cancelled',version=version+1,owner_token=NULL,locked_until_ms=NULL,updated_at_ms=? WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.provision' AND state='planned'",
        params: [input.now, input.ticketId],
      },
      {
        kind: "run",
        sql: "INSERT INTO operations(id,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms) SELECT ?,o.installation_id,a.id,a.runtime_identity_id,o.connection_revision_id,a.image_artifact_id,a.generation,a.control_version,o.controller_epoch,'allocation.cleanup','cleanup',a.id||':cleanup:'||a.generation||':'||a.control_version,'planned',?,json_object('reason',t.terminal_reason,'purpose','tenant','executionMode',json_extract(o.intent_json,'$.executionMode')),?,?,?,? FROM allocations a JOIN tickets t ON t.id=a.ticket_id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE a.ticket_id=?",
        params: [
          input.operationId,
          createHash("sha256")
            .update(`${input.ticketId}:cleanup`)
            .digest("hex"),
          input.now,
          input.now + 30000,
          input.now,
          input.now,
          input.ticketId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.terminated',consumer_id,?,json_object('reason',terminal_reason) FROM tickets WHERE id=?",
        params: [input.now, input.ticketId],
      },
      ...(input.completion ? [completionStatement(input.completion, 202)] : []),
      ...(input.audit
        ? [
            {
              kind: "run" as const,
              sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('controller',?,'ticket.revoke','ticket',?,?,?,?)",
              params: [
                input.audit.actorId,
                input.ticketId,
                input.audit.requestId,
                input.now,
                JSON.stringify({ reason: input.audit.reason }),
              ],
            },
          ]
        : []),
    ];
  }
}

function completionStatement(
  completion: IdempotencyCompletionRef,
  status: 200 | 202,
): {
  kind: "run";
  sql: string;
  params: readonly (string | number)[];
  expectChanges: 1;
} {
  return {
    kind: "run",
    sql: "UPDATE idempotency_keys SET response_status=?,safe_response_json=? WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND request_hash=? AND ticket_id=? AND safe_response_json IS NULL",
    params: [
      status,
      JSON.stringify({ ticketId: completion.ticketId }),
      completion.consumerId,
      completion.routeScope,
      completion.key,
      completion.requestHash,
      completion.ticketId,
    ],
    expectChanges: 1,
  };
}

function endTarget(row: Row): TicketEndTarget {
  return {
    phase: String(row.phase) as TicketPhase,
    version: Number(row.version),
    firstUseConfirmed: Number(row.first_use_confirmed) === 1,
    generation:
      typeof row.generation === "number" || typeof row.generation === "bigint"
        ? Number(row.generation)
        : null,
  };
}

function readRequestedNodeIds(
  value: SqlValue | undefined,
): readonly string[] | undefined {
  return AcceptedAcquireRequestSchema.parse(
    parseStoredJson(value, "accepted ticket request"),
  ).allowedNodeIds;
}

function parseStoredJson(value: SqlValue | undefined, label: string): unknown {
  if (typeof value !== "string") throw new Error(`Invalid ${label}`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`Invalid ${label}`);
  }
}

function toScope(value: unknown): TicketOperatorScope {
  if (value === "all") return "all";
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string")
    : [];
}
