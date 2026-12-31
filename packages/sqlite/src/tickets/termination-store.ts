import { createHash, randomUUID } from "node:crypto";
import { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { TicketTerminationAudit } from "@hitchlet/contracts/ticket-operations";
import { readReturnRetention } from "@hitchlet/environment-lifecycle";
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
  type TicketTerminationIntent,
  type TicketTerminationStore,
} from "@hitchlet/tickets/termination";
import { StorageError, type Storage } from "../index.js";
import type { SqlValue, Statement } from "../protocol.js";

type Row = Record<string, SqlValue>;

/** Shared atomic effects after an allocated Ticket has entered `releasing`. */
export interface SQLiteAllocatedTerminationEffects {
  /** Ticket whose allocation and Lease are being returned. */
  readonly ticketId: string;
  /** Stable cleanup operation identifier. */
  readonly cleanupId: string;
  /** Request hash attached to the cleanup intent. */
  readonly requestHash: string;
  /** Terminal reason already committed on the Ticket. */
  readonly reason: string;
  /** Transition time in Unix milliseconds. */
  readonly now: number;
  /** Observed Ticket owner, included only by the operator termination event path. */
  readonly consumerId?: string;
  /** Allocation generation when the caller observed one. */
  readonly generation?: number;
  /** Independent generation compare-and-set fence. */
  readonly expectedGeneration?: number | null;
  /** Control version fence when the caller observed one. */
  readonly expectedControlVersion?: number;
  /** Optional human-readable detail preserved in the lifecycle event. */
  readonly detail?: string;
  /** Explicit end selection, when present, replaces the accepted retention default. */
  readonly retention?: unknown;
  /** The original end requested execution retention. */
  readonly retainExecution?: boolean;
}

const returnSelectionSql = `SELECT t.id,t.consumer_id,t.terminal_reason,
  CASE WHEN t.ready_at_ms IS NULL THEN '{"mode":"discard"}'
    ELSE COALESCE(?,json_extract(t.request_json,'$.retention'),'{"mode":"discard"}') END AS retention,
  CASE WHEN t.ready_at_ms IS NULL THEN 0 ELSE ? END AS retain_execution
  FROM tickets t WHERE t.id=?`;

const requiresSaveSql =
  "(json_extract(s.retention,'$.mode')<>'discard' OR s.retain_execution=1)";

function returnSelectionArgs(input: {
  readonly ticketId: string;
  readonly retention?: unknown;
  readonly retainExecution?: boolean;
}): readonly SqlValue[] {
  return [
    JSON.stringify(input.retention) ?? null,
    Number(input.retainExecution === true),
    input.ticketId,
  ];
}

// The frozen disk set must still belong to this Ticket, original provision
// operation and exact Lease generation.
const checkoutReturnJoins = `
  JOIN checkout_storage_ticket_bindings b ON b.ticket_id=t.id AND b.owner_id=t.consumer_id
  JOIN allocations a ON a.id=b.allocation_id AND a.ticket_id=t.id
  JOIN leases l ON l.id=b.lease_id AND l.ticket_id=t.id AND l.allocation_id=a.id AND l.generation=a.generation
  JOIN operations p ON p.id=b.provision_operation_id AND p.kind='allocation.provision'
    AND p.allocation_id=a.id AND p.generation=a.generation
  AND json_extract(b.binding_json,'$.consumerId')=b.owner_id
  AND json_extract(b.binding_json,'$.fence.ticketId')=t.id
  AND json_extract(b.binding_json,'$.fence.allocationId')=a.id
  AND json_extract(b.binding_json,'$.fence.leaseId')=l.id
  AND json_extract(b.binding_json,'$.fence.generation')=a.generation
  AND json_extract(b.binding_json,'$.fence.operationId')=p.id`;

function selectedSlotsExist(retention: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM json_each(${retention},'$.workspaceSlotIds') requested
    WHERE NOT EXISTS (
      SELECT 1 FROM json_each(b.binding_json,'$.disks.workspaces') disk
      WHERE json_extract(disk.value,'$.slotId')=requested.value
    )
  )`;
}

/** Builds the common Lease, allocation, renewal, cleanup-operation, and event writes. */
export function allocatedTerminationEffects(
  input: SQLiteAllocatedTerminationEffects,
): Statement[] {
  const eventPayload: string = JSON.stringify({
    reason: input.reason,
    ...(input.detail ? { detail: input.detail } : {}),
  });
  const eventStatement: Statement =
    input.consumerId === undefined
      ? {
          kind: "run",
          sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.terminated',?,? FROM tickets WHERE id=? AND phase='releasing'",
          params: [input.now, eventPayload, input.ticketId],
        }
      : {
          kind: "run",
          sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.terminated',consumer_id,?,json_object('reason',terminal_reason) FROM tickets WHERE id=?",
          params: [input.now, input.ticketId],
        };
  const managedDrain =
    "EXISTS(SELECT 1 FROM hyperv_ubuntu_bases b WHERE b.allocation_id=allocations.id)";
  return [
    {
      kind: "run",
      sql: `UPDATE allocations SET desired_state=CASE WHEN ${managedDrain} THEN desired_state ELSE 'absent' END,
            control_version=control_version+CASE WHEN ${managedDrain} THEN 0 ELSE 1 END,
            version=version+1,updated_at_ms=? WHERE ticket_id=? AND desired_state<>'absent' AND (? IS NULL OR generation=?)
            AND (?=0 OR generation=?) AND (? IS NULL OR control_version=?)
            AND EXISTS(SELECT 1 FROM operations o WHERE o.allocation_id=allocations.id AND o.kind='allocation.provision')`,
      params: [
        input.now,
        input.ticketId,
        input.generation ?? null,
        input.generation ?? null,
        input.expectedGeneration === undefined ? 0 : 1,
        input.expectedGeneration ?? 0,
        input.expectedControlVersion ?? null,
        input.expectedControlVersion ?? null,
      ],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: `UPDATE hyperv_ubuntu_bases SET release_requested_at_ms=?
            WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND release_requested_at_ms IS NULL`,
      params: [input.now, input.ticketId],
    },
    {
      kind: "run",
      sql: `UPDATE nodes SET admission='draining',version=version+1,updated_at_ms=? WHERE admission='enabled' AND id=(
            SELECT b.docker_node_id FROM hyperv_ubuntu_bases b JOIN allocations a ON a.id=b.allocation_id WHERE a.ticket_id=?)`,
      params: [input.now, input.ticketId],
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
      sql: `WITH selection AS (${returnSelectionSql} AND t.phase='releasing')
      INSERT INTO operations(id,installation_id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
      SELECT ?,o.installation_id,a.id,a.runtime_identity_id,o.connection_revision_id,a.image_artifact_id,a.generation,a.control_version,o.controller_epoch,
        'allocation.cleanup','cleanup',a.id||':cleanup:'||a.generation||':'||a.control_version,'planned',?,
        json_object('reason',s.terminal_reason,'purpose','tenant','executionMode',json_extract(o.intent_json,'$.executionMode'),
          'retention',json(s.retention),'retainExecution',json(CASE WHEN s.retain_execution=1 THEN 'true' ELSE 'false' END),
          'saveOperationId',CASE WHEN ${requiresSaveSql} THEN ? END,
          'saveCheckoutId',CASE WHEN json_extract(s.retention,'$.mode')='checkout' OR s.retain_execution=1 THEN ? END,
          'saveControlVersion',a.control_version,
          'returnLeaseId',(SELECT l.id FROM leases l WHERE l.ticket_id=a.ticket_id AND l.allocation_id=a.id AND l.generation=a.generation)),?,?,?,?
      FROM allocations a JOIN selection s ON s.id=a.ticket_id
      JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE a.desired_state='absent'`,
      params: [
        ...returnSelectionArgs(input),
        input.cleanupId,
        input.requestHash,
        randomUUID(),
        randomUUID(),
        input.now,
        input.now + 30_000,
        input.now,
        input.now,
      ],
    },
    // The Checkout save and its complete parent pin set join the original
    // lease-revoking transaction. The native worker only replays this plan.
    {
      kind: "run",
      sql: `WITH selected AS (
        SELECT b.owner_id AS owner, json_extract(b.binding_json,'$.disks') AS disks,
          json_extract(o.intent_json,'$.retention') AS retention,
          json_extract(o.intent_json,'$.retainExecution') AS retain,
          json_extract(o.intent_json,'$.saveOperationId') AS save_id,
          json_extract(o.intent_json,'$.saveCheckoutId') AS checkout_id,
          json_object('operationId',json_extract(o.intent_json,'$.saveOperationId'),
            'ticketId',b.ticket_id,'leaseId',b.lease_id,'allocationId',b.allocation_id,
            'generation',o.generation,'controlVersion',o.control_version) AS fence
        FROM tickets t ${checkoutReturnJoins}
        JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.cleanup'
          AND o.generation=a.generation AND o.control_version=a.control_version
        WHERE t.id=? AND t.phase='releasing' AND o.id=? AND l.state='revoking'
          AND json_extract(o.intent_json,'$.returnLeaseId')=l.id
          AND json_extract(o.intent_json,'$.saveOperationId') IS NOT NULL
          AND ${selectedSlotsExist("json_extract(o.intent_json,'$.retention')")}
      )
      INSERT INTO checkout_storage_operations(owner_id,id,kind,idempotency_key,request_json,state,updated_at,reserved_bytes,plan_json)
      SELECT owner,save_id,'save',save_id,
        json_object('disks',json(disks),'retention',json(retention),'fence',json(fence),
          'retainExecution',json(CASE WHEN retain=1 THEN 'true' ELSE 'false' END),'reservedBytes',0,'checkoutId',checkout_id),
        'pending',?,0,hitchlet_capture_plan(disks,retention,fence,retain,checkout_id)
      FROM selected`,
      params: [
        input.ticketId,
        input.cleanupId,
        new Date(input.now).toISOString(),
      ],
    },
    {
      kind: "run",
      sql: `INSERT INTO checkout_storage_pins(owner_id,pin_id,version_id)
        SELECT s.owner_id,s.id,json_extract(target.value,'$.parentVersionId')
        FROM operations o JOIN allocations a ON a.id=o.allocation_id
        JOIN tickets t ON t.id=a.ticket_id
        JOIN checkout_storage_operations s ON s.owner_id=t.consumer_id
          AND s.id=json_extract(o.intent_json,'$.saveOperationId')
        JOIN json_each(s.plan_json,'$.targets') target
        WHERE o.id=? AND s.kind='save'`,
      params: [input.cleanupId],
    },
    {
      kind: "run",
      sql: `WITH selection AS (${returnSelectionSql})
        UPDATE tickets SET version=version WHERE id=(SELECT id FROM selection)
        AND EXISTS (SELECT 1 FROM selection s WHERE NOT ${requiresSaveSql} OR EXISTS (
          SELECT 1 FROM operations o JOIN checkout_storage_operations save
            ON save.owner_id=s.consumer_id AND save.id=json_extract(o.intent_json,'$.saveOperationId')
          WHERE o.id=? AND save.kind='save' AND save.state='pending'
            AND json_array_length(save.plan_json,'$.targets')>0
            AND NOT EXISTS (
              SELECT 1 FROM json_each(save.plan_json,'$.targets') target
              WHERE NOT EXISTS (SELECT 1 FROM checkout_storage_pins pin
                WHERE pin.owner_id=save.owner_id AND pin.pin_id=save.id
                  AND pin.version_id=json_extract(target.value,'$.parentVersionId'))
            )
        ))`,
      params: [...returnSelectionArgs(input), input.cleanupId],
      expectChanges: 1,
    },
    eventStatement,
  ];
}

/** Projects the Ticket boundary and retains the original SQLite write transactions. */
export class SQLiteTicketTerminationStore implements TicketTerminationStore {
  public constructor(private readonly storage: Storage) {}

  public async cancelTarget(
    ticketId: string,
    consumerId: string,
  ): Promise<TicketEndTarget | undefined> {
    const row = await this.storage.get<Row>(
      "SELECT t.phase,t.version,t.consumer_id,a.generation,(l.claimed_at_ms IS NOT NULL) AS first_use_confirmed,CASE WHEN t.phase='ready' THEN json_extract(t.request_json,'$.retention') END AS accepted_retention FROM tickets t LEFT JOIN allocations a ON a.ticket_id=t.id LEFT JOIN leases l ON l.ticket_id=t.id WHERE t.id=? AND t.consumer_id=?",
      [ticketId, consumerId],
    );
    return row === undefined ? undefined : endTarget(row);
  }

  public async revokeTarget(
    ticketId: string,
  ): Promise<TicketRevocationTarget | undefined> {
    const row = await this.storage.get<Row>(
      "SELECT t.phase,t.version,t.consumer_id,t.request_json,i.image_id,a.generation,a.node_id,a.machine_id,(l.claimed_at_ms IS NOT NULL) AS first_use_confirmed,CASE WHEN t.phase='ready' THEN json_extract(t.request_json,'$.retention') END AS accepted_retention FROM tickets t JOIN image_versions i ON i.id=t.image_version_id LEFT JOIN allocations a ON a.ticket_id=t.id LEFT JOIN leases l ON l.ticket_id=t.id WHERE t.id=?",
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

  /**
   * Adds the source grant to an already decided Ticket termination.
   * @param intent - Versioned Ticket write supplied by the Ticket use case.
   * @param revocationId - The parent revocation created in the same transaction.
   * @returns Ticket effects to batch with the source grant and caller receipt.
   */
  public profileRevocationStatements(
    intent: TicketTerminationIntent,
    revocationId: string,
  ): Statement[] {
    const termination: Statement[] =
      intent.kind === "queued"
        ? this.queuedTerminationStatements(intent.write)
        : this.allocatedTerminationStatements(intent.write);
    return [
      ...termination,
      {
        kind: "run",
        sql: "UPDATE tickets SET scheduling_reason_json=json_object('code','PROFILE_GRANT_REVOKED','profileRevocationId',?) WHERE id=?",
        params: [revocationId, intent.write.ticketId],
        expectChanges: 1,
      },
    ];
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
        ? [terminationAudit(input.audit, input.ticketId, input.now)]
        : []),
    ];
  }
  public async cancelAllocated(input: AllocatedTicketEnd): Promise<void> {
    try {
      await this.write(this.allocatedTerminationStatements(input));
    } catch (error) {
      if (error instanceof TicketWriteConflict && input.phase === "ready") {
        const unsupported = await this.storage.get(
          `WITH selection AS (${returnSelectionSql} AND t.phase='ready' AND t.consumer_id=? AND t.version=?)
          SELECT 1 FROM selection s WHERE ${requiresSaveSql} AND NOT EXISTS (
            SELECT 1 FROM selection t ${checkoutReturnJoins}
            WHERE a.generation=? AND a.desired_state='present' AND l.state IN ('active','revoking')
              AND NOT EXISTS (SELECT 1 FROM hyperv_ubuntu_bases base WHERE base.allocation_id=a.id)
              AND ${selectedSlotsExist("t.retention")}
          )`,
          [
            ...returnSelectionArgs(input),
            input.consumerId,
            input.version,
            input.generation,
          ],
        );
        if (unsupported) throw new ApplicationError("environment_unsupported");
      }
      throw error;
    }
  }
  public allocatedTerminationStatements(
    input: AllocatedTicketEnd,
  ): Statement[] {
    readReturnRetention(input.retention, input.retainExecution);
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
      ...allocatedTerminationEffects({
        ticketId: input.ticketId,
        consumerId: input.consumerId,
        cleanupId: input.operationId,
        requestHash: createHash("sha256")
          .update(`${input.ticketId}:cleanup`)
          .digest("hex"),
        reason: input.reason,
        now: input.now,
        generation: input.generation,
        retention: input.retention,
        ...(input.retainExecution === true ? { retainExecution: true } : {}),
        ...(input.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: input.expectedGeneration }),
      }),
      ...(input.completion
        ? [completionStatement(input.completion, 202, input.operationId)]
        : []),
      ...(input.audit
        ? [terminationAudit(input.audit, input.ticketId, input.now)]
        : []),
    ];
  }
}

/**
 * Persists the authorized actor and action in the same transaction as termination.
 * @param audit - Attribution supplied by the Ticket use case.
 * @param ticketId - Ticket affected by the action.
 * @param now - Unix milliseconds used by the original termination.
 * @returns The audit statement associated with this transition.
 */
function terminationAudit(
  audit: TicketTerminationAudit,
  ticketId: string,
  now: number,
): Statement {
  const delegation: boolean = audit.kind === "delegation_recall";
  return {
    kind: "run",
    sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES(?,?,?,'ticket',?,?,?,?)",
    params: [
      delegation ? "consumer" : "controller",
      audit.actorId,
      delegation ? "ticket.delegation.recall" : "ticket.revoke",
      ticketId,
      audit.requestId,
      now,
      JSON.stringify({ reason: audit.reason }),
    ],
  };
}

function completionStatement(
  completion: IdempotencyCompletionRef,
  status: 200 | 202,
  operationId?: string,
): {
  kind: "run";
  sql: string;
  params: readonly SqlValue[];
  expectChanges: 1;
} {
  return {
    kind: "run",
    sql: "UPDATE idempotency_keys SET response_status=?,safe_response_json=?,operation_id=(SELECT id FROM operations WHERE id=?) WHERE consumer_id=? AND route_scope=? AND idempotency_key=? AND request_hash=? AND ticket_id=? AND safe_response_json IS NULL",
    params: [
      status,
      JSON.stringify({ ticketId: completion.ticketId }),
      operationId ?? null,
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
    ...(row.accepted_retention == null
      ? {}
      : {
          acceptedRetention: () =>
            parseStoredJson(
              row.accepted_retention,
              "accepted ticket retention",
            ),
        }),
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
