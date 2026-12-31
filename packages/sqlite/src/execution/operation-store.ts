import { retainedVmStageClaimSql } from "../checkout-storage-stage-capacity.js";
import { replaceProject, type ProjectAudit } from "./project-replacement.js";
import { hostAvailableSql } from "../inventory/host-power.js";
import {
  retiredGuestAccessRevokedSql,
  retiredGuestParentProofSql,
} from "./recovered-docker.js";
import { retainedHostClaimsSql } from "./recovered-host-capacity.js";
import { isIPv4 } from "node:net";
import { allocatedTerminationEffects } from "../tickets/termination-store.js";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import { delegatedAuthorityUntilSql } from "../tickets/delegation-authority.js";
import {
  checkoutVolumeCreateEffectKey,
  isCheckoutVolumeCreateEffectKey,
  type ExecutionFailure,
} from "@hitchlet/contracts/internal";
import type {
  CleanupCompletion,
  CleanupReturnProgress,
  ProvisioningLeaseTerms,
  ReadyHandoff,
} from "@hitchlet/environment-lifecycle";
import type { EnvironmentLifecycleFacts } from "@hitchlet/contracts/environment-lifecycle";
import type { EnvironmentReadyTransaction } from "@hitchlet/contracts/lease-environment";
import type {
  TicketLifecycleAction,
  TicketLifecycleSnapshot,
  TicketPhaseTransition,
} from "@hitchlet/contracts/ticket-lifecycle";
import { TicketSummarySchema } from "@hitchlet/contracts";
import { LeaseContractEvidenceKind } from "@hitchlet/contracts/ticket-return";
import { SQLiteHitchletTicketLedger } from "../tickets/hitchlet-ticket-ledger.js";
import { createHash } from "node:crypto";
import type { Statement } from "../protocol.js";
import { StorageError, type Storage } from "../index.js";
import { sqliteCurrentTimeMs } from "../transaction-clock.js";
import {
  childPoolReturnsPendingSql,
  childReturnsSettledSql,
} from "../tickets/branch-return-fence.js";
import {
  cleanupRunningSql,
  decodeEnvironmentLifecycle,
} from "../environment-lifecycle-facts.js";
import type {
  ProjectReplacement,
  OwnedResource,
  ReadyReceipt,
  CreateEffect,
  BoundProvisionContract,
  ClaimedIntegrityAudit,
  ClaimedOperation,
  FrozenProvisionInputs,
  FailedOperationFacts,
  OperationDeferral,
  DockerProvisionRecovery,
  OperationRetryIntent,
  JournaledResource,
  ProvisionAttemptFacts,
  ProvisionCompletionClaim,
  ProvisionContractBinding,
  ResourceJournalEntry,
} from "@hitchlet/execution-contract";

import {
  decodeBoundContract,
  decodeClaim,
  decodeJournaledResource,
  decodeProvisionAttempt,
  decodeProvisionInputs,
  storedString,
  textOrNull,
} from "./operation-facts.js";

/** A Docker exit observed while waiting for readiness needs one immediate recovery check. */
function dockerExitNeedsRecovery(now: string): string {
  return `(kind='allocation.provision' AND (deadline_ms IS NULL OR deadline_ms>${now})
    AND json_extract(result_json,'$.awaitedDockerReadiness')=1
    AND json_extract(result_json,'$.dockerRestartAttempts') IS NULL
    AND json_extract(result_json,'$.readinessExitHandled') IS NULL
    AND json_extract(result_json,'$.firstExecutionFailure.provider')='docker'
    AND json_extract(result_json,'$.firstExecutionFailure.category')='process_exited'
    AND EXISTS(SELECT 1 FROM allocations a JOIN tickets t ON t.id=a.ticket_id
      WHERE a.id=operations.allocation_id AND a.desired_state='present'
        AND a.control_version=operations.control_version AND t.phase='provisioning'))`;
}

type Row = Record<string, string | number | bigint | null>;

// The batch acquires its IMMEDIATE write lock before sampling the clock.
const operationWriteClock = `WITH operation_clock(now_ms) AS MATERIALIZED (
  SELECT max(?, ${sqliteCurrentTimeMs})
)`;

// Keep subordinate effects inside the workload while fencing delivery and release.
const unknownCreateState = `(json_extract(e.value,'$.state')='unknown'
 OR json_extract(e.value,'$.peer.state')='unknown'
 OR json_extract(e.value,'$.wire.state')='unknown')`;

const restartingDocker =
  "json_type(operations.result_json,'$.dockerRestartAttempts') IS NOT NULL";

// The original allocation authority also fences a restart of the same workload.
const provisionAdmissionFence = `EXISTS (
     SELECT 1 FROM allocations a
      WHERE a.id=operations.allocation_id AND a.desired_state='present' AND a.control_version=operations.control_version
        AND NOT EXISTS(SELECT 1 FROM hyperv_ubuntu_bases b WHERE b.allocation_id=a.id AND b.release_requested_at_ms IS NOT NULL)
        AND COALESCE(${delegatedAuthorityUntilSql("a.ticket_id")},9223372036854775807)>(SELECT now_ms FROM operation_clock)
        AND EXISTS (
          SELECT 1 FROM nodes n JOIN machines m ON m.id=n.machine_id
          JOIN provider_connections pc ON pc.id=n.provider_connection_id
           WHERE n.id=a.node_id
             AND (n.admission='enabled' OR (${restartingDocker} AND n.admission='draining'))
             AND (m.admission='enabled' OR (${restartingDocker} AND m.admission='draining'))
             AND ${hostAvailableSql("m", "(SELECT now_ms FROM operation_clock)")} AND n.observed_health='healthy'
             AND n.observed_at_ms<=(SELECT now_ms FROM operation_clock)
             AND n.observed_at_ms+${NODE_OBSERVATION_MAX_AGE_MS}>(SELECT now_ms FROM operation_clock) AND pc.enabled=1
        )
   )
   AND EXISTS (SELECT 1 FROM system_maintenance WHERE paused=0 AND disk_state='healthy' AND recovery_json IS NULL)
   AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`;

// An ancestor's cleanup cannot occupy a claim slot until its child contracts settle.
const cleanupBranchReadySql = `NOT EXISTS(${childPoolReturnsPendingSql("operations.allocation_id")})
  AND ${childReturnsSettledSql("(SELECT a.ticket_id FROM allocations a WHERE a.id=operations.allocation_id)")}`;

const cleanupEpochCurrentSql = `(controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
  OR (json_extract(intent_json,'$.executionMode')='simulator' AND NOT EXISTS(SELECT 1 FROM installations)))`;

// Read the first return decision when a recovered binding uses a new control version.
// Both the new operation and the original policy remain immutable.
function cleanupReturnIntentSql(operation: string): string {
  return `COALESCE((SELECT json_set(${operation}.intent_json,
      '$.retention',json_extract(previous.intent_json,'$.retention'),
      '$.retainExecution',json(previous.intent_json -> '$.retainExecution'),
      '$.saveOperationId',json_extract(previous.intent_json,'$.saveOperationId'),
      '$.saveCheckoutId',json_extract(previous.intent_json,'$.saveCheckoutId'),
      '$.saveControlVersion',json_extract(previous.intent_json,'$.saveControlVersion'),
      '$.returnLeaseId',json_extract(previous.intent_json,'$.returnLeaseId'))
    FROM operations previous WHERE previous.allocation_id=${operation}.allocation_id
      AND previous.generation=${operation}.generation AND previous.kind='allocation.cleanup'
      AND previous.control_version<${operation}.control_version
      AND json_type(previous.intent_json,'$.retention')='object'
    ORDER BY previous.control_version LIMIT 1),${operation}.intent_json)`;
}

// Allocations already accepted before the topology rule may still return using
// their original ownership, including any in-flight create effects.
const provisionTopologyAllowedSql = `NOT EXISTS(
  SELECT 1 FROM allocations allocation
  JOIN image_artifacts image ON image.id=allocation.image_artifact_id AND image.environment_kind='vm'
  JOIN nodes node ON node.id=allocation.node_id
  JOIN pools_with_vm_ancestor guest ON guest.id=node.pool_id
  WHERE allocation.id=operations.allocation_id
)`;

/**
 * Resolves the immutable journal decision or the registered capability for an existing plan.
 * @param intent - Qualified column holding the original frozen operation intent.
 * @param result - Qualified column holding durable claim and execution metadata.
 * @returns A SQL expression with one binding for the registered capabilities.
 */
function requiresCreateJournalSql(intent: string, result: string): string {
  return `COALESCE(json_extract(${result},'$.requiresCreateJournal'),(SELECT value FROM json_each(?) WHERE key=json_extract(${intent},'$.executionMode')),0)`;
}

// Restore only this allocation's effective debit on a re-enrolled host.
function restoreRecoveredComputeCapacity(
  allocationId: string,
  now: number,
): Statement {
  return {
    kind: "run",
    sql: `WITH held AS (${retainedHostClaimsSql}), outstanding AS (
      SELECT enrollment_id,sum(cpu_millis) AS cpu,sum(memory_mib) AS memory,
        sum(CASE WHEN allocation_id=? THEN cpu_millis ELSE 0 END) AS released_cpu,
        sum(CASE WHEN allocation_id=? THEN memory_mib ELSE 0 END) AS released_memory
      FROM held GROUP BY enrollment_id HAVING released_cpu>0 OR released_memory>0
    ), restored AS (
      SELECT e.machine_id,
        e.recovery_cpu_millis-o.cpu+o.released_cpu AS cpu,
        e.recovery_memory_mib-o.memory+o.released_memory AS memory
      FROM outstanding o JOIN host_enrollments e ON e.id=o.enrollment_id
    )
    UPDATE capacity_pools AS p
    SET total_cpu_millis=max(p.total_cpu_millis,p.system_cpu_millis,restored.cpu),
        total_memory_mib=max(p.total_memory_mib,p.system_memory_mib,restored.memory),
        version=p.version+1,updated_at_ms=?
    FROM restored WHERE restored.machine_id=p.machine_id AND p.parent_allocation_id IS NULL
      AND (p.total_cpu_millis<max(p.system_cpu_millis,restored.cpu)
        OR p.total_memory_mib<max(p.system_memory_mib,restored.memory))`,
    params: [allocationId, allocationId, now],
  };
}

/** D04's cohesive SQLite boundary for durable operation claims and receipts. */
export class SQLiteOperationStore
  implements EnvironmentReadyTransaction<ReadyReceipt, OwnedResource>
{
  private readonly executionPolicyJson: string;
  private readonly contracts: SQLiteHitchletTicketLedger;

  constructor(
    private readonly db: Storage,
    executionPolicy: Readonly<Record<string, boolean>>,
  ) {
    this.executionPolicyJson = JSON.stringify(executionPolicy);
    this.contracts = new SQLiteHitchletTicketLedger(db);
  }

  async dueAllocationWork(
    installationId: string,
    epoch: number,
    now: number,
    kind: "allocation.provision" | "allocation.cleanup" | null,
  ): Promise<{ operationId: string; runtimeIdentityId: string | null }[]> {
    return this.db.all<{
      operationId: string;
      runtimeIdentityId: string | null;
    }>(
      `SELECT id AS operationId, COALESCE(runtime_identity_id,
        (SELECT a.runtime_identity_id FROM allocations a WHERE a.id=operations.allocation_id)) AS runtimeIdentityId
       FROM operations WHERE (kind<>'allocation.cleanup' OR ${cleanupBranchReadySql}) AND (kind<>'allocation.provision' OR ${provisionTopologyAllowedSql}) AND kind IN ('allocation.provision','allocation.cleanup') AND (? IS NULL OR kind=?) AND json_extract(intent_json,'$.executionMode') IN (SELECT key FROM json_each(?)) AND (installation_id=? OR installation_id IS NULL) AND controller_epoch<=? AND (?=(SELECT controller_epoch FROM installations WHERE singleton=1) OR (json_extract(intent_json,'$.executionMode')='simulator' AND NOT EXISTS(SELECT 1 FROM installations))) AND ((state IN ('planned','unknown','failed') AND (next_check_at_ms<=? OR ${dockerExitNeedsRecovery("?")})) OR (state='running' AND locked_until_ms<=?))
       ORDER BY next_check_at_ms,id`,
      [
        kind,
        kind,
        this.executionPolicyJson,
        installationId,
        epoch,
        epoch,
        now,
        now,
        now,
      ],
    );
  }

  async dueOperations(
    installationId: string,
    epoch: number,
    now: number,
    includeCleanup = true,
  ): Promise<string[]> {
    const work = await this.dueAllocationWork(
      installationId,
      epoch,
      now,
      includeCleanup ? null : "allocation.provision",
    );
    return work.map((item) => item.operationId);
  }

  async dueCleanupOperations(
    installationId: string,
    epoch: number,
    now: number,
  ): Promise<string[]> {
    const work = await this.dueAllocationWork(
      installationId,
      epoch,
      now,
      "allocation.cleanup",
    );
    return work.map((item) => item.operationId);
  }

  async dueIntegrityAudits(
    now: number,
    limit = -1,
  ): Promise<
    {
      operationId: string;
      operationVersion: number;
      runtimeIdentityId: string;
    }[]
  > {
    const rows: Row[] = await this.db.all<Row>(
      `SELECT o.id,o.version,a.runtime_identity_id
         FROM operations o JOIN allocations a ON a.id=o.allocation_id
         LEFT JOIN tickets t ON t.id=a.ticket_id
         LEFT JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
        WHERE o.kind='allocation.provision' AND json_extract(o.intent_json,'$.executionMode') IN (SELECT key FROM json_each(?) WHERE key<>'simulator')
          AND o.state='succeeded' AND a.desired_state='present' AND a.control_version=o.control_version
          AND (t.phase='ready' OR (b.allocation_id IS NOT NULL AND b.release_requested_at_ms IS NULL))
          AND COALESCE(json_extract(o.result_json,'$.integrity.nextCheckAtMs'),0)<=?
        ORDER BY COALESCE(json_extract(o.result_json,'$.integrity.nextCheckAtMs'),0),o.id LIMIT ?`,
      [this.executionPolicyJson, now, limit],
    );
    return rows.flatMap((row: Row) =>
      typeof row.id === "string"
        ? [
            {
              operationId: row.id,
              operationVersion: Number(row.version),
              runtimeIdentityId: storedString(row.runtime_identity_id),
            },
          ]
        : [],
    );
  }

  async integrityManifest(
    allocationId: string,
    generation: number,
  ): Promise<
    {
      key: string;
      ownership: "owned" | "reference";
      observed: "present" | "missing";
    }[]
  > {
    const rows: Row[] = await this.db.all<Row>(
      "SELECT COALESCE(provider_id,id) AS id,kind,ownership,observed_state,ownership_json FROM managed_resources WHERE allocation_id=? AND generation=? ORDER BY kind,id",
      [allocationId, generation],
    );
    return rows.map((row: Row) => ({
      key: `${storedString(row.kind)}:${storedString(row.id)}`,
      ownership: row.ownership === "owned" ? "owned" : "reference",
      observed: row.observed_state === "present" ? "present" : "missing",
    }));
  }

  async claimIntegrityAudit(input: {
    operationId: string;
    operationVersion: number;
    token: string;
    epoch: number;
    now: number;
    intervalMs: number;
  }): Promise<ClaimedIntegrityAudit | undefined> {
    const { operationId, operationVersion, token, epoch, now, intervalMs } =
      input;
    // Reserve the next observation time with its claim so recovery cannot see
    // the replacement epoch paired with an integrity result from the old epoch.
    const [result, stored]: unknown[] = await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE operations
             SET controller_epoch=?,owner_token=?,locked_until_ms=(SELECT now_ms FROM operation_clock)+30000,
                 version=version+1,updated_at_ms=(SELECT now_ms FROM operation_clock),
                 result_json=json_set(COALESCE(result_json,'{}'),'$.integrity',json_object('state','checking','nextCheckAtMs',(SELECT now_ms FROM operation_clock)+?))
           WHERE id=? AND kind='allocation.provision' AND state='succeeded' AND version=? AND controller_epoch<=?
             AND (SELECT controller_epoch FROM installations WHERE singleton=1)=?
             AND (owner_token IS NULL OR locked_until_ms<=(SELECT now_ms FROM operation_clock))
             AND COALESCE(json_extract(result_json,'$.integrity.nextCheckAtMs'),0)<=(SELECT now_ms FROM operation_clock)
             AND EXISTS(SELECT 1 FROM allocations a LEFT JOIN tickets t ON t.id=a.ticket_id
                        LEFT JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
                         WHERE a.id=operations.allocation_id AND a.desired_state='present' AND a.control_version=operations.control_version
                           AND (t.phase='ready' OR (b.allocation_id IS NOT NULL AND b.release_requested_at_ms IS NULL)))`,
        params: [
          now,
          epoch,
          token,
          intervalMs,
          operationId,
          operationVersion,
          epoch,
          epoch,
        ],
      },
      {
        kind: "get",
        sql: "SELECT o.*,a.ticket_id,a.image_validation_id,a.purpose,a.node_id,a.control_version AS allocation_control_version,a.desired_state,a.runtime_identity_id,a.resolved_provision_contract_id,a.actual_resources_json,t.version AS ticket_version,t.phase AS ticket_phase FROM operations o JOIN allocations a ON a.id=o.allocation_id LEFT JOIN tickets t ON t.id=a.ticket_id WHERE o.id=? AND o.owner_token=?",
        params: [operationId, token],
      },
    ]);
    if ((result as { changes: bigint }).changes !== 1n) return undefined;
    const row: Row | undefined = stored as Row | undefined;
    const operation: ClaimedOperation | undefined = row
      ? decodeClaim(row)
      : undefined;
    if (!row || !operation) return undefined;
    return {
      operation,
      ticketVersion: Number(row.ticket_version),
      receiptSnapshot: textOrNull(row.actual_resources_json),
    };
  }

  /** Records guest observations without changing desired state or releasing claims. */
  async recordInfrastructureAudit(input: {
    operationId: string;
    allocationId: string;
    token: string;
    operationVersion: number;
    controlVersion: number;
    epoch: number;
    now: number;
    observed: "running" | "stopped" | "absent" | "unknown";
    diagnostic: string | null;
    guestHost?: string;
  }): Promise<void> {
    const {
      operationId,
      allocationId,
      token,
      operationVersion,
      controlVersion,
      epoch,
      now,
      observed,
      diagnostic,
      guestHost,
    } = input;
    if (
      guestHost !== undefined &&
      (observed !== "running" || !isIPv4(guestHost))
    )
      throw new TypeError("Invalid verified Hyper-V guest address");
    const result =
      guestHost === undefined
        ? "json_set(result_json,'$.integrity',json(?))"
        : "json_set(result_json,'$.integrity',json(?),'$.infrastructure.guestHost',?)";
    try {
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE operations SET result_json=${result},
                  owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
                WHERE id=? AND allocation_id=? AND state='succeeded' AND owner_token=? AND version=?
                  AND controller_epoch=? AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
                  AND locked_until_ms>max(?,${sqliteCurrentTimeMs})`,
          params: [
            JSON.stringify({
              state:
                observed === "running"
                  ? "healthy"
                  : observed === "unknown"
                    ? "unknown"
                    : "lost",
              reason:
                diagnostic === null ? null : safeObservationReason(diagnostic),
              observedAtMs: now,
              nextCheckAtMs: now + 30_000,
            }),
            ...(guestHost === undefined ? [] : [guestHost]),
            now,
            operationId,
            allocationId,
            token,
            operationVersion,
            epoch,
            now,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: `UPDATE allocations SET observed_state=?,version=version+1,updated_at_ms=?
                WHERE id=? AND desired_state='present' AND control_version=?
                  AND EXISTS(SELECT 1 FROM hyperv_ubuntu_bases b
                              WHERE b.allocation_id=allocations.id AND b.release_requested_at_ms IS NULL)`,
          params: [observed, now, allocationId, controlVersion],
          expectChanges: 1,
        },
      ]);
    } catch (error) {
      if (
        !(error instanceof StorageError) ||
        error.code !== "STORAGE_CAS_FAILED"
      )
        throw error;
    }
  }

  async recordIntegrityAudit(input: {
    operationId: string;
    allocationId: string;
    ticketId: string;
    token: string;
    operationVersion: number;
    controlVersion: number;
    epoch: number;
    now: number;
    state: "healthy" | "unknown";
    reason?: string;
    endpointHost?: string;
    endpointPort?: number;
  }): Promise<boolean> {
    if (
      input.endpointPort !== undefined &&
      (input.endpointHost === undefined ||
        !Number.isInteger(input.endpointPort) ||
        input.endpointPort < 1 ||
        input.endpointPort > 65535)
    )
      throw new Error("Invalid refreshed SSH endpoint port");
    if (input.endpointHost !== undefined && input.state !== "healthy")
      throw new Error(
        "An access endpoint can only refresh with healthy evidence",
      );
    try {
      const refreshPort = input.endpointPort !== undefined;
      const operationResult =
        input.endpointHost === undefined
          ? "json_set(COALESCE(result_json,'{}'),'$.integrity',json(?))"
          : refreshPort
            ? "json_set(COALESCE(result_json,'{}'),'$.access.host',?,'$.access.port',?,'$.integrity',json(?))"
            : "json_set(json_set(COALESCE(result_json,'{}'),'$.access.host',?),'$.integrity',json(?))";
      const allocationReceipt =
        input.endpointHost === undefined
          ? "actual_resources_json"
          : refreshPort
            ? "json_set(actual_resources_json,'$.receipt.access.host',?,'$.receipt.access.port',?)"
            : "json_set(actual_resources_json,'$.receipt.access.host',?)";
      const operationParams =
        input.endpointHost === undefined
          ? [
              JSON.stringify({
                state: input.state,
                reason: input.reason ?? null,
                observedAtMs: input.now,
                nextCheckAtMs: input.now + 30_000,
              }),
            ]
          : [
              input.endpointHost,
              ...(refreshPort ? [input.endpointPort!] : []),
              JSON.stringify({
                state: input.state,
                reason: input.reason ?? null,
                observedAtMs: input.now,
                nextCheckAtMs: input.now + 30_000,
              }),
            ];
      await this.db.batchTransaction([
        {
          kind: "run",
          sql: `UPDATE operations SET result_json=${operationResult},owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=? WHERE id=? AND state='succeeded' AND owner_token=? AND version=? AND controller_epoch=? AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1) AND locked_until_ms>max(?,${sqliteCurrentTimeMs}) AND EXISTS(SELECT 1 FROM allocations a JOIN tickets t ON t.id=a.ticket_id WHERE a.id=operations.allocation_id AND a.id=? AND a.ticket_id=? AND a.desired_state='present' AND a.control_version=? AND t.phase='ready')`,
          params: [
            ...operationParams,
            input.now,
            input.operationId,
            input.token,
            input.operationVersion,
            input.epoch,
            input.now,
            input.allocationId,
            input.ticketId,
            input.controlVersion,
          ],
          expectChanges: 1,
        },
        {
          kind: "run",
          sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) SELECT 'ticket',t.id,t.version,?,t.consumer_id,?,json(?) FROM tickets t JOIN allocations a ON a.ticket_id=t.id WHERE t.id=? AND a.id=? AND a.observed_state=?",
          params: [
            input.state === "healthy"
              ? "allocation.observation_recovered"
              : "allocation.observation_unknown",
            input.now,
            JSON.stringify({
              allocationId: input.allocationId,
              operationId: input.operationId,
              ...(input.state === "unknown"
                ? { reason: safeObservationReason(input.reason) }
                : {}),
            }),
            input.ticketId,
            input.allocationId,
            input.state === "healthy" ? "unknown" : "running",
          ],
        },
        {
          kind: "run",
          sql: `UPDATE allocations SET actual_resources_json=${allocationReceipt},observed_state=?,version=version+1,updated_at_ms=? WHERE id=? AND desired_state='present' AND control_version=? AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=allocations.ticket_id AND t.phase='ready') AND EXISTS(SELECT 1 FROM operations o WHERE o.id=? AND o.state='succeeded' AND o.version=? AND o.controller_epoch=? AND o.owner_token IS NULL)`,
          params: [
            ...(input.endpointHost === undefined
              ? []
              : [
                  input.endpointHost,
                  ...(refreshPort ? [input.endpointPort!] : []),
                ]),
            input.state === "healthy" ? "running" : "unknown",
            input.now,
            input.allocationId,
            input.controlVersion,
            input.operationId,
            input.operationVersion + 1,
            input.epoch,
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

  async claimOperation(input: {
    operationId: string;
    installationId: string;
    epoch: number;
    token: string;
    now: number;
  }): Promise<ClaimedOperation | undefined> {
    const { operationId, installationId, epoch, token, now } = input;
    const [claimed, row]: unknown[] = await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE operations SET result_json=CASE
              WHEN kind<>'allocation.provision' THEN result_json
              WHEN ${dockerExitNeedsRecovery("(SELECT now_ms FROM operation_clock)")}
                THEN json_set(result_json,'$.readinessExitHandled',1)
              WHEN ${requiresCreateJournalSql("intent_json", "result_json")} AND attempt_count=0
                THEN json_set(COALESCE(result_json,'{}'),'$.requiresCreateJournal',1,'$.createJournalVersion',1)
              ELSE json_set(COALESCE(result_json,'{}'),'$.requiresCreateJournal',${requiresCreateJournalSql("intent_json", "result_json")})
            END,state='running',controller_epoch=?,owner_token=?,locked_until_ms=(SELECT now_ms FROM operation_clock)+30000,
                attempt_count=attempt_count+1,version=version+1,updated_at_ms=(SELECT now_ms FROM operation_clock)
           WHERE id=? AND kind IN ('allocation.provision','allocation.cleanup')
             AND (kind<>'allocation.cleanup' OR ${cleanupBranchReadySql})
             AND (kind<>'allocation.provision' OR ${provisionTopologyAllowedSql})
             AND json_extract(intent_json,'$.executionMode') IN (SELECT key FROM json_each(?))
             AND (installation_id=? OR installation_id IS NULL) AND controller_epoch<=?
             AND (?=(SELECT controller_epoch FROM installations WHERE singleton=1)
               OR (json_extract(intent_json,'$.executionMode')='simulator' AND NOT EXISTS(SELECT 1 FROM installations)))
             AND ((state IN ('planned','unknown','failed') AND (next_check_at_ms<=(SELECT now_ms FROM operation_clock) OR ${dockerExitNeedsRecovery("(SELECT now_ms FROM operation_clock)")}))
               OR (state='running' AND locked_until_ms<=(SELECT now_ms FROM operation_clock)))`,
        params: [
          now,
          this.executionPolicyJson,
          this.executionPolicyJson,
          epoch,
          token,
          operationId,
          this.executionPolicyJson,
          installationId,
          epoch,
          epoch,
        ],
      },
      {
        kind: "get",
        sql: `SELECT o.*,a.ticket_id,a.image_validation_id,a.purpose,a.node_id,a.control_version AS allocation_control_version,
          a.desired_state,a.runtime_identity_id,a.resolved_provision_contract_id,
          CASE WHEN o.kind='allocation.cleanup' THEN ${cleanupReturnIntentSql("o")} END AS return_intent_json
          FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE o.id=? AND o.owner_token=?`,
        params: [operationId, token],
      },
    ]);
    if ((claimed as { changes: bigint }).changes !== 1n || !row)
      return undefined;
    return decodeClaim(row as Row);
  }

  async assertProvisionActive(
    operationId: string,
    token: string,
    version: number,
    now: number,
  ): Promise<number> {
    const [row] = (await this.db.batchTransaction([
      {
        kind: "get",
        sql: `${operationWriteClock}
          UPDATE operations SET locked_until_ms=(SELECT now_ms FROM operation_clock)+30000
          WHERE id=? AND owner_token=? AND version=? AND state='running'
            AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND (deadline_ms IS NULL OR deadline_ms>(SELECT now_ms FROM operation_clock))
            AND ${provisionAdmissionFence}
          RETURNING CASE WHEN deadline_ms IS NULL THEN locked_until_ms ELSE min(deadline_ms,locked_until_ms) END AS authority_until_ms`,
        params: [now, operationId, token, version],
      },
    ])) as readonly (Row | undefined)[];
    if (!row)
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Provision claim is no longer current",
      );
    return Number(row.authority_until_ms);
  }

  async renewCleanupClaim(
    operationId: string,
    token: string,
    version: number,
    now: number,
  ): Promise<number> {
    const [row] = (await this.db.batchTransaction([
      {
        kind: "get",
        sql: `${operationWriteClock}
          UPDATE operations SET locked_until_ms=(SELECT now_ms FROM operation_clock)+30000
          WHERE id=? AND kind='allocation.cleanup' AND state='running' AND owner_token=? AND version=?
            AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND ${cleanupEpochCurrentSql}
            AND ${cleanupBranchReadySql}
            AND EXISTS(SELECT 1 FROM allocations a WHERE a.id=operations.allocation_id
              AND a.generation=operations.generation AND a.control_version=operations.control_version
              AND a.desired_state='absent')
          RETURNING locked_until_ms`,
        params: [now, operationId, token, version],
      },
    ])) as readonly (Row | undefined)[];
    if (!row)
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Cleanup claim is no longer current",
      );
    return Number(row.locked_until_ms);
  }

  async recordCleanupReturnProgress(
    input: CleanupReturnProgress,
  ): Promise<void> {
    const { allocationId, operationId, now, receipt, computeExit } = input;
    const savedHandoff = receipt === undefined ? null : JSON.stringify(receipt);
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE operations SET result_json=json_set(COALESCE(result_json,'{}'),
              '$.returnHandoff',json(COALESCE(json_extract(result_json,'$.returnHandoff'),?)),
              '$.returnComputeExit',json(COALESCE(json_extract(result_json,'$.returnComputeExit'),?))
            ),updated_at_ms=(SELECT now_ms FROM operation_clock)
          WHERE id=? AND kind='allocation.cleanup' AND allocation_id=? AND generation=? AND control_version=?
            AND state='running' AND owner_token=? AND version=? AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND ${cleanupEpochCurrentSql} AND ${cleanupBranchReadySql}
            AND (? IS NULL OR (json_extract(${cleanupReturnIntentSql("operations")},'$.saveOperationId')=json_extract(?,'$.saveReceipt.operationId') AND
              json_extract(${cleanupReturnIntentSql("operations")},'$.saveCheckoutId') IS json_extract(?,'$.saveReceipt.checkoutId') AND
              (json_extract(result_json,'$.returnHandoff') IS NULL OR json_extract(result_json,'$.returnHandoff')=json(?))))
            AND EXISTS(SELECT 1 FROM allocations a WHERE a.id=operations.allocation_id
              AND a.generation=operations.generation AND a.control_version=operations.control_version
              AND a.desired_state='absent' AND a.ticket_id IS ?)
            AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.allocation_id=operations.allocation_id
              AND o.kind='allocation.provision' AND (
                (o.state='running' AND o.locked_until_ms>(SELECT now_ms FROM operation_clock))
                OR (${requiresCreateJournalSql("o.intent_json", "o.result_json")} AND o.attempt_count>0
                  AND COALESCE(json_extract(o.result_json,'$.createJournalVersion'),0)<>1)
                OR EXISTS(SELECT 1 FROM json_each(COALESCE(o.result_json,'{}'),'$.createEffects') e WHERE ${unknownCreateState})
              ))`,
        params: [
          now,
          savedHandoff,
          computeExit === undefined ? null : JSON.stringify(computeExit),
          operationId,
          allocationId,
          input.generation,
          input.controlVersion,
          input.token,
          input.operationVersion,
          savedHandoff,
          savedHandoff,
          savedHandoff,
          savedHandoff,
          input.ticketId,
          this.executionPolicyJson,
        ],
        expectChanges: 1,
      },
      ...(computeExit === undefined
        ? []
        : [
            restoreRecoveredComputeCapacity(allocationId, now),
            {
              kind: "run" as const,
              // The original combined claim still covers scratch until Storage
              // owns its accounted copy and the remaining cleanup finishes.
              sql: `UPDATE capacity_claims SET
                state=CASE WHEN scratch_mib=0 THEN 'released' ELSE state END,
                released_at_ms=CASE WHEN scratch_mib=0 THEN ? ELSE NULL END,
                cpu_millis=CASE WHEN scratch_mib=0 THEN cpu_millis ELSE 0 END,
                memory_mib=CASE WHEN scratch_mib=0 THEN memory_mib ELSE 0 END,
                release_evidence_ref=?,version=version+1,updated_at_ms=?
              WHERE allocation_id=? AND state<>'released' AND component IN ('runtime','combined')
                AND (component='runtime' OR cpu_millis>0 OR memory_mib>0)`,
              params: [now, operationId, now, allocationId],
            },
          ]),
    ]);
  }

  async renewDockerIntegrityAudit(
    operationId: string,
    token: string,
    version: number,
    now: number,
  ): Promise<number> {
    const [row] = (await this.db.batchTransaction([
      {
        kind: "get",
        sql: `${operationWriteClock}
          UPDATE operations SET locked_until_ms=(SELECT now_ms FROM operation_clock)+30000
          WHERE id=? AND kind='allocation.provision' AND state='succeeded' AND owner_token=? AND version=?
            AND json_extract(intent_json,'$.executionMode')='docker'
            AND json_extract(result_json,'$.integrity.state')='checking'
            AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
            AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND EXISTS(SELECT 1 FROM allocations a
              LEFT JOIN tickets t ON t.id=a.ticket_id
              LEFT JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
              WHERE a.id=operations.allocation_id AND a.generation=operations.generation
                AND a.control_version=operations.control_version AND a.desired_state='present'
                AND (t.phase='ready' OR (b.allocation_id IS NOT NULL AND b.release_requested_at_ms IS NULL)))
          RETURNING locked_until_ms`,
        params: [now, operationId, token, version],
      },
    ])) as readonly (Row | undefined)[];
    if (!row)
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Docker integrity audit claim is no longer current",
      );
    return Number(row.locked_until_ms);
  }

  async replaceProject(
    claim: ProjectAudit,
    change: ProjectReplacement,
    now: number,
  ): Promise<void> {
    await replaceProject(this.db, claim, change, now);
  }

  async beforeCreate(input: {
    operationId: string;
    token: string;
    operationVersion: number;
    effect: CreateEffect;
    now: number;
  }) {
    const key = input.effect.key ?? input.effect.kind;
    if (
      key.startsWith("volume_checkout_") &&
      (input.effect.kind !== "volume" || !isCheckoutVolumeCreateEffectKey(key))
    )
      throw new Error("Invalid checkout volume create effect");
    const wire = input.effect.key === "container_wire";
    const path = wire
      ? "$.createEffects.container.wire"
      : input.effect.key === "container_peer"
        ? "$.createEffects.container.peer"
        : `$.createEffects.${key}`;
    const wireFence = wire
      ? `AND json_extract(result_json,'$.createEffects.container.state')='observed'
         AND json_extract(result_json,'$.createEffects.container.peer.state')='observed'
         AND ?='hitchlet-wire-' || json_extract(result_json,'$.createEffects.container.resourceId')
         AND ?='container'`
      : "";
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock} UPDATE operations SET result_json=json_set(COALESCE(result_json,'{}'),?,json(?)) WHERE id=? AND kind='allocation.provision' AND owner_token=? AND version=? AND state='running' AND locked_until_ms>(SELECT now_ms FROM operation_clock) AND (deadline_ms IS NULL OR deadline_ms>(SELECT now_ms FROM operation_clock)) AND NOT (${restartingDocker}) AND ${provisionAdmissionFence} AND json_extract(result_json,'$.createJournalVersion')=1 AND json_type(result_json,?) IS NULL ${wireFence}`,
        params: [
          input.now,
          path,
          JSON.stringify({
            ...input.effect,
            state: "unknown",
            // The evidence timeline uses the operation clock supplied by the worker.
            requestedAtMs: input.now,
          }),
          input.operationId,
          input.token,
          input.operationVersion,
          path,
          ...(wire ? [input.effect.name, input.effect.kind] : []),
        ],
        expectChanges: 1,
      },
    ]);
  }

  async unknownCreateEffects(allocationId: string): Promise<boolean> {
    return !!(await this.db.get(
      `SELECT 1 FROM operations o WHERE o.allocation_id=? AND o.kind='allocation.provision' AND ((${requiresCreateJournalSql("o.intent_json", "o.result_json")} AND o.attempt_count>0 AND COALESCE(json_extract(o.result_json,'$.createJournalVersion'),0)<>1) OR EXISTS(SELECT 1 FROM json_each(COALESCE(o.result_json,'{}'),'$.createEffects') e WHERE ${unknownCreateState})) LIMIT 1`,
      [allocationId, this.executionPolicyJson],
    ));
  }

  async markProvisioning(
    move: TicketPhaseTransition<
      TicketLifecycleAction.BeginProvisioning,
      "reserved",
      "provisioning"
    >,
    now: number,
  ): Promise<void> {
    const managed = await this.db.get<{
      allocation_id: string;
      lease_id: string;
      operation_id: string;
      generation: bigint;
      control_version: bigint;
    }>(
      `SELECT a.id AS allocation_id,l.id AS lease_id,o.id AS operation_id,a.generation,a.control_version
         FROM allocations a JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
         JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision'
         JOIN leases l ON l.allocation_id=a.id AND l.generation=a.generation
        WHERE a.ticket_id=?`,
      [move.ticketId],
    );
    const statements: Statement[] = [
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE tickets SET phase=?,version=version+1,updated_at_ms=(SELECT now_ms FROM operation_clock)
           WHERE id=? AND phase=? AND version=? AND (provision_deadline_ms IS NULL OR provision_deadline_ms>(SELECT now_ms FROM operation_clock))
             AND COALESCE(${delegatedAuthorityUntilSql("tickets.id")},9223372036854775807)>(SELECT now_ms FROM operation_clock)`,
        params: [now, move.to, move.ticketId, move.from, move.expectedVersion],
        expectChanges: 1,
      },
    ];
    if (!managed) {
      await this.db.batchTransaction(statements);
      return;
    }
    await this.contracts.begin(
      {
        kind: LeaseContractEvidenceKind.Provision,
        ticketId: move.ticketId,
        allocationId: managed.allocation_id,
        leaseId: managed.lease_id,
        operationId: managed.operation_id,
        generation: Number(managed.generation),
        controlVersion: Number(managed.control_version),
      },
      move.expectedVersion,
      statements,
    );
  }

  public async readTicketLifecycle(
    ticketId: string,
  ): Promise<TicketLifecycleSnapshot | undefined> {
    const row = await this.db.get<Row>(
      "SELECT id,phase,version FROM tickets WHERE id=?",
      [ticketId],
    );
    return row === undefined
      ? undefined
      : {
          ticketId: String(row.id),
          phase: TicketSummarySchema.shape.phase.parse(row.phase),
          version: Number(row.version),
        };
  }

  public async readEnvironmentLifecycle(
    allocationId: string,
  ): Promise<EnvironmentLifecycleFacts | undefined> {
    const row = await this.db.get<Row>(
      `SELECT a.id,a.generation,a.control_version,a.desired_state,a.observed_state,
              a.cleanup_status,a.manifest_complete,b.release_requested_at_ms,${cleanupRunningSql} AS cleanup_running
         FROM allocations a LEFT JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id WHERE a.id=?`,
      [allocationId],
    );
    return row ? decodeEnvironmentLifecycle(row) : undefined;
  }
  async ticketHandoffContext(
    ticketId: string,
  ): Promise<
    | { ticket: TicketLifecycleSnapshot; terms: ProvisioningLeaseTerms }
    | undefined
  > {
    const row = await this.db.get<{
      request_json: string;
      version: bigint;
      authority_until_ms: bigint | null;
    }>(
      `SELECT t.request_json,t.version,${delegatedAuthorityUntilSql("t.id")} AS authority_until_ms
         FROM tickets t WHERE t.id=? AND t.phase='provisioning'`,
      [ticketId],
    );
    if (!row) return undefined;
    const request: unknown = JSON.parse(row.request_json);
    if (!isStoredObject(request)) throw new Error("Invalid persisted contract");
    const lease: unknown = request.lease;
    if (!isStoredObject(lease)) throw new Error("Invalid persisted object");
    return {
      ticket: { ticketId, phase: "provisioning", version: Number(row.version) },
      terms: {
        requestedSeconds: Number(lease.requestedSeconds),
        maximumLifetimeSeconds: Number(lease.maximumLifetimeSeconds),
        ...(row.authority_until_ms === null
          ? {}
          : { authorityUntilMs: Number(row.authority_until_ms) }),
      },
    };
  }
  async recordResource(input: ResourceJournalEntry): Promise<void> {
    const kind: string =
      input.kind === "storage_reference" ? "volume" : input.kind;
    const checkoutKey =
      input.kind === "volume" &&
      input.ownership === "owned" &&
      input.details.checkoutSlotId !== undefined
        ? checkoutVolumeCreateEffectKey(input.details.checkoutSlotId)
        : undefined;
    const ownershipJson: string = JSON.stringify(input.identity);
    const storedOwnership = checkoutKey
      ? `json_set(?,'$.controlVersion',(SELECT control_version FROM operations WHERE id=json_extract(?,'$.operationId')))`
      : "?";
    // Only replaceProject may change the attempt marker. A cleanup snapshot
    // with no remaining children cannot erase or invent an attempt.
    const details = { ...input.details };
    if (kind === "container") {
      if (
        details.projectPeerId === undefined &&
        details.projectWireId === undefined
      )
        delete details.projectReplacementId;
    }
    const detailsJson: string = JSON.stringify(details);
    // Upgraded rows retain their assigned UUID. A repeated receipt locates only the same owner.
    const existing = await this.db.get<{ id: string }>(
      "SELECT id FROM managed_resources WHERE allocation_id=? AND generation=? AND node_id=? AND kind=? AND provider_id=? AND ownership=?",
      [
        input.allocationId,
        input.generation,
        input.nodeId,
        kind,
        input.id,
        input.ownership,
      ],
    );
    const bytes = createHash("sha256")
      .update(
        JSON.stringify([
          "hitchlet-managed-resource-v1",
          input.allocationId,
          input.generation,
          input.nodeId,
          kind,
          input.ownership,
          input.id,
        ]),
      )
      .digest();
    bytes[6] = (bytes[6]! & 0x0f) | 0x80;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytes.subarray(0, 16).toString("hex");
    const internalId =
      existing?.id ??
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    const statements: Statement[] = [
      {
        kind: "run",
        sql: `INSERT INTO managed_resources(id,allocation_id,node_id,generation,kind,provider_id,ownership,ownership_json,cleanup_policy,observed_state,details_json) VALUES(?,?,?,?,?,?,?,${storedOwnership},?,'present',?) ON CONFLICT(id) DO UPDATE SET observed_state='present',details_json=json_patch(managed_resources.details_json,CASE WHEN json_array_length(json_extract(excluded.details_json,'$.publishedPorts'))=0 AND json_array_length(json_extract(managed_resources.details_json,'$.publishedPorts'))>0 THEN json_set(excluded.details_json,'$.publishedPorts',json_extract(managed_resources.details_json,'$.publishedPorts')) ELSE excluded.details_json END) WHERE managed_resources.allocation_id=excluded.allocation_id AND managed_resources.generation=excluded.generation AND managed_resources.node_id=excluded.node_id AND managed_resources.kind=excluded.kind AND managed_resources.provider_id=excluded.provider_id AND managed_resources.ownership=excluded.ownership
          AND (excluded.kind<>'volume' OR excluded.ownership<>'owned' OR json_extract(managed_resources.details_json,'$.checkoutSlotId') IS json_extract(excluded.details_json,'$.checkoutSlotId'))`,
        params: [
          internalId,
          input.allocationId,
          input.nodeId,
          input.generation,
          kind,
          input.id,
          input.ownership,
          ownershipJson,
          ...(checkoutKey ? [ownershipJson] : []),
          input.ownership === "reference" ? "keep" : "destroy",
          detailsJson,
        ],
        expectChanges: 1,
      },
    ];
    if (
      input.ownership === "owned" &&
      ["network_policy", "volume", "container", "vm"].includes(kind)
    ) {
      const member: unknown = input.details.memberName;
      const key =
        checkoutKey ??
        (member === "gateway" && (kind === "container" || kind === "volume")
          ? `${kind}_gateway`
          : kind);
      const replacement = input.details.projectReplacementId;
      if (replacement !== undefined && typeof replacement !== "string")
        throw new Error("Invalid project replacement ID");
      const peerId = input.details.projectPeerId;
      if (
        kind === "container" &&
        peerId !== undefined &&
        typeof peerId !== "string"
      )
        throw Error("Invalid project peer identity");
      if (kind === "container" && typeof peerId === "string") {
        if (!/^[0-9a-f]{64}$/.test(peerId) || peerId === input.id)
          throw Error("Invalid project peer identity");
        statements.push({
          kind: "run",
          sql: `UPDATE operations SET result_json=json_set(result_json,
            '$.createEffects.container.peer.state','observed',
            '$.createEffects.container.peer.resourceId',?,
            '$.createEffects.container.peer.observedAtMs',?)
            WHERE id=json_extract(?,'$.operationId') AND allocation_id=? AND generation=?
             AND runtime_identity_id=json_extract(?,'$.runtimeIdentityId') AND kind='allocation.provision'
             AND json_extract(result_json,'$.createEffects.container.resourceId')=?
             AND json_extract(result_json,'$.createEffects.container.peer.name')=?
             AND connection_revision_id=json_extract(?,'$.connectionRevisionId')
             AND json_extract(result_json,'$.createEffects.container.replacement.id') IS ?
             AND NOT EXISTS (SELECT 1 FROM json_each(result_json,'$.createEffects.container.replacements') old
                 WHERE ? IN (json_extract(old.value,'$.peer.resourceId'),json_extract(old.value,'$.wire.resourceId')))
             AND (json_extract(result_json,'$.createEffects.container.peer.state')='unknown'
              OR (json_extract(result_json,'$.createEffects.container.peer.state')='observed'
               AND json_extract(result_json,'$.createEffects.container.peer.resourceId')=?))`,
          params: [
            peerId,
            input.observedAtMs,
            ownershipJson,
            input.allocationId,
            input.generation,
            ownershipJson,
            input.id,
            "hitchlet-peer-" + input.id,
            ownershipJson,
            replacement ?? null,
            peerId,
            peerId,
          ],
          expectChanges: 1,
        });
      }
      const wireId = input.details.projectWireId;
      if (kind === "container" && wireId !== undefined) {
        if (
          typeof wireId !== "string" ||
          !/^[0-9a-f]{64}$/.test(wireId) ||
          wireId === input.id ||
          (peerId !== undefined && typeof peerId !== "string")
        )
          throw new Error("Invalid Docker wire helper identity");
        // Lost replies may be recovered by inspecting the same helper. A
        // replacement must not overwrite the original evidence or workload row.
        statements.push({
          kind: "run",
          sql: `UPDATE operations SET result_json=json_set(result_json,
            '$.createEffects.container.wire.state','observed',
            '$.createEffects.container.wire.resourceId',?,
            '$.createEffects.container.wire.observedAtMs',?)
            WHERE id=json_extract(?,'$.operationId') AND allocation_id=? AND generation=?
             AND runtime_identity_id=json_extract(?,'$.runtimeIdentityId')
             AND connection_revision_id=json_extract(?,'$.connectionRevisionId')
             AND kind='allocation.provision'
             AND json_extract(result_json,'$.createEffects.container.resourceId')=?
             AND EXISTS(SELECT 1 FROM allocations a WHERE a.id=operations.allocation_id
               AND a.generation=operations.generation AND a.node_id=?)
             AND json_extract(result_json,'$.createEffects.container.peer.resourceId')<>?
             AND json_extract(result_json,'$.createEffects.container.peer.resourceId')=COALESCE(?,json_extract(result_json,'$.createEffects.container.peer.resourceId'))
             AND json_extract(result_json,'$.createEffects.container.replacement.id') IS ?
             AND NOT EXISTS (SELECT 1 FROM json_each(result_json,'$.createEffects.container.replacements') old
                 WHERE ? IN (json_extract(old.value,'$.peer.resourceId'),json_extract(old.value,'$.wire.resourceId')))
             AND json_extract(result_json,'$.createEffects.container.wire.name')=?
             AND (json_extract(result_json,'$.createEffects.container.wire.state')='unknown'
               OR (json_extract(result_json,'$.createEffects.container.wire.state')='observed'
                 AND json_extract(result_json,'$.createEffects.container.wire.resourceId')=?))`,
          params: [
            wireId,
            input.observedAtMs,
            ownershipJson,
            input.allocationId,
            input.generation,
            ownershipJson,
            ownershipJson,
            input.id,
            input.nodeId,
            wireId,
            typeof peerId === "string" ? peerId : null,
            replacement ?? null,
            wireId,
            "hitchlet-wire-" + input.id,
            wireId,
          ],
          expectChanges: 1,
        });
      }
      const path = `$.createEffects.${key}`;
      const observedAt = `${path}.observedAtMs`;
      const cleanupClaim = input.cleanupClaim;
      // The create identity owns the slot. The current cleanup claim may observe it after one control step.
      const checkoutControl = cleanupClaim
        ? `a.desired_state='absent' AND a.control_version=operations.control_version+1
           AND EXISTS(SELECT 1 FROM operations cleanup
             JOIN leases l ON l.allocation_id=a.id AND l.generation=a.generation AND l.ticket_id=a.ticket_id
             JOIN tickets t ON t.id=l.ticket_id
             WHERE cleanup.id=? AND cleanup.owner_token=? AND cleanup.version=? AND cleanup.kind='allocation.cleanup'
               AND cleanup.allocation_id=a.id AND cleanup.generation=a.generation AND cleanup.control_version=a.control_version
               AND cleanup.runtime_identity_id=operations.runtime_identity_id AND cleanup.connection_revision_id=operations.connection_revision_id
               AND cleanup.state='running' AND cleanup.locked_until_ms>${sqliteCurrentTimeMs}
               AND cleanup.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
               AND l.id=json_extract(${cleanupReturnIntentSql("cleanup")},'$.returnLeaseId')
               AND l.state IN ('revoking','revoked') AND t.phase='releasing')`
        : `a.desired_state='present' AND a.control_version=operations.control_version`;
      const checkoutFence = checkoutKey
        ? `AND json_extract(result_json,?)=? AND json_extract(result_json,?)='volume'
           AND allocation_id=json_extract(?,'$.allocationId') AND generation=json_extract(?,'$.generation')
           AND COALESCE(operations.installation_id,(SELECT installation_id FROM installations WHERE singleton=1))=json_extract(?,'$.installationId')
           AND EXISTS(SELECT 1 FROM allocations a WHERE a.id=operations.allocation_id AND a.generation=operations.generation
             AND a.node_id=? AND a.purpose=json_extract(?,'$.purpose') AND a.cleanup_status<>'complete'
             AND a.control_version=json_extract(?,'$.controlVersion') AND ${checkoutControl})`
        : "";
      statements.push({
        kind: "run",
        sql: `UPDATE operations SET result_json=json_set(result_json,?,'observed',?,?,?,${checkoutKey ? "COALESCE(json_extract(result_json,?),?)" : "?"}) WHERE id=json_extract(?,'$.operationId') AND allocation_id=? AND generation=? AND runtime_identity_id=json_extract(?,'$.runtimeIdentityId') AND connection_revision_id=json_extract(?,'$.connectionRevisionId') AND kind='allocation.provision' AND json_extract(result_json,?)=json_extract(?,'$.nativeName') AND (json_extract(result_json,?)='unknown' OR (json_extract(result_json,?)='observed' AND json_extract(result_json,?)=?)) AND EXISTS(SELECT 1 FROM allocations a JOIN resolved_provision_contracts c ON c.id=a.resolved_provision_contract_id WHERE a.id=operations.allocation_id AND c.contract_hash=json_extract(?,'$.contractHash')) ${checkoutFence}`,
        params: [
          `${path}.state`,
          `${path}.resourceId`,
          input.id,
          observedAt,
          ...(checkoutKey ? [observedAt] : []),
          input.observedAtMs,
          ownershipJson,
          input.allocationId,
          input.generation,
          ownershipJson,
          ownershipJson,
          `${path}.name`,
          detailsJson,
          `${path}.state`,
          `${path}.state`,
          `${path}.resourceId`,
          input.id,
          detailsJson,
          ...(checkoutKey
            ? [
                `${path}.key`,
                checkoutKey,
                `${path}.kind`,
                ownershipJson,
                ownershipJson,
                ownershipJson,
                input.nodeId,
                ownershipJson,
                ownershipJson,
                ...(cleanupClaim
                  ? [
                      cleanupClaim.operationId,
                      cleanupClaim.token,
                      cleanupClaim.version,
                    ]
                  : []),
              ]
            : []),
        ],
        ...(checkoutKey ? { expectChanges: 1 } : {}),
      });
    }
    await this.db.batchTransaction(statements);
  }
  async provisionInputs(
    allocationId: string,
  ): Promise<FrozenProvisionInputs | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      `SELECT COALESCE(json_extract(pr.intent_json,'$.runtimeConfig'),json_extract(pr.intent_json,'$.executionSnapshot.config')) AS frozen_config_json,
              a.purpose,COALESCE(t.request_json,json_extract(v.accepted_contract_json,'$.request'),
                CASE WHEN a.purpose='infrastructure' THEN a.resource_contract_json END) AS request_json,
              COALESCE(t.accepted_contract_json,v.accepted_contract_json,json_extract(pr.intent_json,'$.infrastructure')) AS accepted_contract_json,
              w.disposition AS workspace_disposition, cb.binding_json AS checkout_binding_json,
              a.node_id,a.resolved_provision_contract_id,a.runtime_identity_id,n.version AS node_version,COALESCE(t.version,v.version) AS subject_version,
              CASE a.purpose WHEN 'validation' THEN json_extract(v.accepted_contract_json,'$.artifactRef')
                WHEN 'infrastructure' THEN json_extract(pr.intent_json,'$.infrastructure.artifactRef') ELSE art.artifact_ref END AS artifact_ref,
              CASE a.purpose WHEN 'validation' THEN json_extract(v.accepted_contract_json,'$.digest')
                WHEN 'infrastructure' THEN json_extract(pr.intent_json,'$.infrastructure.digest') ELSE art.content_digest END AS content_digest,
              art.guest_os,art.architecture,
              CASE a.purpose WHEN 'validation' THEN json_extract(v.accepted_contract_json,'$.requirements')
                WHEN 'infrastructure' THEN json_extract(pr.intent_json,'$.infrastructure.requirements') ELSE art.requirements_json END AS requirements_json,
              CASE a.purpose WHEN 'validation' THEN json_extract(v.accepted_contract_json,'$.access')
                WHEN 'infrastructure' THEN json_extract(pr.intent_json,'$.infrastructure.access') ELSE art.access_recipe_json END AS access_recipe_json
         FROM allocations a JOIN nodes n ON n.id=a.node_id LEFT JOIN tickets t ON a.ticket_id=t.id
         LEFT JOIN project_workspaces w ON w.ticket_id=t.id
         LEFT JOIN checkout_storage_ticket_bindings cb ON cb.ticket_id=t.id AND cb.allocation_id=a.id
         LEFT JOIN image_validations v ON v.id=a.image_validation_id
         JOIN image_artifacts art ON art.id=a.image_artifact_id
         LEFT JOIN operations pr ON pr.allocation_id=a.id AND pr.kind='allocation.provision' WHERE a.id=?`,
      [allocationId],
    );
    return row ? decodeProvisionInputs(row) : undefined;
  }
  async cleanupResources(
    allocationId: string,
    generation: number,
  ): Promise<JournaledResource[]> {
    const rows: Row[] = await this.db.all<Row>(
      "SELECT COALESCE(provider_id,id) AS id,kind,ownership,ownership_json,details_json FROM managed_resources WHERE allocation_id=? AND generation=? AND ownership='owned' ORDER BY CASE kind WHEN 'container' THEN 1 WHEN 'vm' THEN 1 WHEN 'network_policy' THEN 2 ELSE 3 END,id",
      [allocationId, generation],
    );
    return rows.map(decodeJournaledResource);
  }
  async resolvedContract(
    id: string,
  ): Promise<BoundProvisionContract | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      "SELECT contract_hash,selection_hash,node_id,storage_bindings_json FROM resolved_provision_contracts WHERE id=?",
      [id],
    );
    return row ? decodeBoundContract(row) : undefined;
  }
  async bindResolvedContract(input: ProvisionContractBinding): Promise<void> {
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          INSERT INTO resolved_provision_contracts(
            id,node_id,selection_hash,resolved_at_ms,network_profile_revision_id,
            platform_deny_revision_id,contract_hash,storage_bindings_json,network_binding_json
          )
          SELECT ?,a.node_id,?,c.now_ms,?,?,?,?,?
            FROM allocations a
            JOIN nodes n ON n.id=a.node_id
            JOIN machines m ON m.id=n.machine_id
            JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision'
            LEFT JOIN tickets t ON t.id=a.ticket_id
            LEFT JOIN image_validations v ON v.id=a.image_validation_id
            LEFT JOIN hyperv_ubuntu_bases b ON b.allocation_id=a.id
            CROSS JOIN operation_clock c
           WHERE a.id=? AND a.generation=? AND a.control_version=?
             AND a.desired_state='present' AND a.resolved_provision_contract_id IS NULL
             AND n.version=? AND n.observed_health='healthy'
             AND n.observed_at_ms<=c.now_ms AND n.observed_at_ms+${NODE_OBSERVATION_MAX_AGE_MS}>c.now_ms
             AND ${hostAvailableSql("m", "(SELECT now_ms FROM operation_clock)")}
             AND o.id=? AND o.owner_token=? AND o.version=? AND o.state='running'
             AND o.generation=a.generation AND o.control_version=a.control_version
             AND o.locked_until_ms>c.now_ms AND (o.deadline_ms IS NULL OR o.deadline_ms>c.now_ms)
             AND (o.controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)
               OR (json_extract(o.intent_json,'$.executionMode')='simulator' AND NOT EXISTS(SELECT 1 FROM installations)))
             AND (CASE a.purpose
                   WHEN 'tenant' THEN json_extract(t.accepted_contract_json,'$.selectionHash')
                   WHEN 'validation' THEN json_extract(v.accepted_contract_json,'$.selectionHash')
                   WHEN 'infrastructure' THEN json_extract(o.intent_json,'$.infrastructure.selectionHash')
                  END)=?
             AND json_extract(COALESCE(t.accepted_contract_json,v.accepted_contract_json,
                   json_extract(o.intent_json,'$.infrastructure')),'$.network.networkProfileRevisionId')=?
             AND json_extract(COALESCE(t.accepted_contract_json,v.accepted_contract_json,
                   json_extract(o.intent_json,'$.infrastructure')),'$.network.platformDenyRevisionId')=?
             AND (
               (a.purpose='tenant' AND t.phase IN ('reserved','provisioning') AND t.version=? AND (t.provision_deadline_ms IS NULL OR t.provision_deadline_ms>c.now_ms)
                 AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>c.now_ms)
               OR (a.purpose='validation' AND v.state IN ('queued','running') AND v.version=? AND v.deadline_ms>c.now_ms)
               OR (a.purpose='infrastructure' AND b.allocation_id IS NOT NULL AND b.release_requested_at_ms IS NULL
                 AND json_extract(o.intent_json,'$.infrastructure.network.networkProfileRevisionId')=?)
             )
             AND NOT EXISTS (
               SELECT 1 FROM profile_grant_revocations r
                WHERE r.network_profile_revision_id=COALESCE(t.network_profile_revision_id,json_extract(v.accepted_contract_json,'$.networkRevisionId'),?)
             )
             AND NOT EXISTS (
               SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id
                WHERE g.ticket_id=t.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM json_each(v.accepted_contract_json,'$.storageBindings') binding
                JOIN profile_grant_revocations r ON r.storage_profile_revision_id=json_extract(binding.value,'$.storageProfileRevisionId')
             )`,
        params: [
          input.now,
          input.contractId,
          input.selectionHash,
          input.networkRevisionId,
          input.denyRevisionId,
          input.contractHash,
          JSON.stringify(input.storageBindings),
          JSON.stringify(input.networkBinding),
          input.allocationId,
          input.generation,
          input.controlVersion,
          input.nodeVersion,
          input.operationId,
          input.ownerToken,
          input.operationVersion,
          input.selectionHash,
          input.networkRevisionId,
          input.denyRevisionId,
          input.subjectVersion,
          input.subjectVersion,
          input.networkRevisionId,
          input.networkRevisionId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET resolved_provision_contract_id=?,version=version+1,updated_at_ms=? WHERE id=? AND generation=? AND control_version=? AND desired_state='present' AND resolved_provision_contract_id IS NULL",
        params: [
          input.contractId,
          input.now,
          input.allocationId,
          input.generation,
          input.controlVersion,
        ],
        expectChanges: 1,
      },
    ]);
  }
  async createOperation(
    allocationId: string,
  ): Promise<ProvisionAttemptFacts | undefined> {
    const row: Row | undefined = await this.db.get<Row>(
      "SELECT id,state,locked_until_ms,attempt_count FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
      [allocationId],
    );
    return row ? decodeProvisionAttempt(row) : undefined;
  }

  async readFailedOperation(
    operationId: string,
  ): Promise<FailedOperationFacts | undefined> {
    const operation: Row | undefined = await this.db.get<Row>(
      `SELECT o.version,o.attempt_count,a.purpose,a.id AS allocation_id,a.ticket_id,a.image_validation_id,
              CASE a.purpose WHEN 'tenant' THEN t.version WHEN 'validation' THEN v.version ELSE a.version END AS subject_version
         FROM operations o JOIN allocations a ON a.id=o.allocation_id
         LEFT JOIN tickets t ON t.id=a.ticket_id
         LEFT JOIN image_validations v ON v.id=a.image_validation_id
        WHERE o.id=? AND o.state='failed' AND o.kind IN ('allocation.provision','allocation.cleanup')
          AND json_extract(o.intent_json,'$.executionMode') IN (SELECT key FROM json_each(?))`,
      [operationId, this.executionPolicyJson],
    );
    if (!operation) return undefined;
    let kind: FailedOperationFacts["subject"]["kind"];
    let id: string;
    switch (operation.purpose) {
      case "tenant":
        kind = "ticket";
        id = storedString(operation.ticket_id);
        break;
      case "validation":
        kind = "image_validation";
        id = storedString(operation.image_validation_id);
        break;
      case "infrastructure":
        kind = "environment";
        id = storedString(operation.allocation_id);
        break;
      default:
        throw new Error("Invalid allocation operation subject");
    }
    return {
      id: operationId,
      version: Number(operation.version),
      attemptCount: Number(operation.attempt_count),
      subject: { kind, id, version: Number(operation.subject_version) },
    };
  }

  async commitRetry(input: OperationRetryIntent): Promise<void> {
    const {
      id: operationId,
      version,
      attemptCount,
      subject,
      reason,
      now,
      audit,
    }: OperationRetryIntent = input;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE operations SET state='unknown',attempt_count=CASE WHEN ${requiresCreateJournalSql("intent_json", "result_json")} AND COALESCE(json_extract(result_json,'$.createJournalVersion'),0)<>1 THEN MAX(attempt_count,1) ELSE 0 END,next_check_at_ms=?,owner_token=NULL,locked_until_ms=NULL,result_json=json_patch(COALESCE(result_json,'{}'),json(?)),version=version+1,updated_at_ms=?
          WHERE id=? AND state='failed' AND version=? AND EXISTS (
            SELECT 1 FROM allocations a
            LEFT JOIN tickets t ON t.id=a.ticket_id
            LEFT JOIN image_validations v ON v.id=a.image_validation_id
            WHERE a.id=operations.allocation_id
              AND (CASE a.purpose WHEN 'tenant' THEN 'ticket' WHEN 'validation' THEN 'image_validation' ELSE 'environment' END)=?
              AND (CASE a.purpose WHEN 'tenant' THEN t.id WHEN 'validation' THEN v.id ELSE a.id END)=?
              AND (CASE a.purpose WHEN 'tenant' THEN t.version WHEN 'validation' THEN v.version ELSE a.version END)=?
          )`,
        params: [
          this.executionPolicyJson,
          now,
          JSON.stringify({
            code: "operator_retry_requested",
            reason: reason,
            previousAttempts: attemptCount,
          }),
          now,
          operationId,
          version,
          subject.kind,
          subject.id,
          subject.version,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES(?,?,?,'operation.retry_requested',?,?)",
        params: [
          subject.kind,
          subject.id,
          subject.version,
          now,
          JSON.stringify({
            operationId,
            reason: reason,
            previousAttempts: attemptCount,
          }),
        ],
      },
      ...(audit
        ? [
            {
              kind: "run" as const,
              sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'operation.retry','operation',?,?,?,?)",
              params: [
                audit.actorId,
                operationId,
                audit.requestId,
                now,
                JSON.stringify({
                  reason: reason,
                  expectedVersion: version,
                }),
              ],
            },
          ]
        : []),
    ]);
  }

  async completeReady(
    input: ReadyHandoff,
    ticket: TicketPhaseTransition<
      TicketLifecycleAction.ConfirmDelivery,
      "provisioning",
      "ready"
    >,
  ): Promise<void> {
    const {
      receipt,
      starts,
      claimBy,
      expires,
      renewUntil,
      operationId,
      token,
      operationVersion,
      allocationId,
      generation,
      controlVersion,
      ticketId,
      contractId,
      objects,
    } = input;
    if (ticket.ticketId !== ticketId) {
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Delivery targets a different Ticket",
      );
    }
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE operations SET state='succeeded',result_json=json_patch(json_remove(COALESCE(result_json,'{}'),'$.code','$.diagnostic','$.reason'),json_remove(json(?),'$.returnHandoff')),owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
          WHERE id=? AND owner_token=? AND version=? AND state='running'
            AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND (deadline_ms IS NULL OR deadline_ms>(SELECT now_ms FROM operation_clock))
            AND ?>(SELECT now_ms FROM operation_clock)
            AND ?>(SELECT now_ms FROM operation_clock)
            AND EXISTS(SELECT 1 FROM tickets t CROSS JOIN operation_clock c
              WHERE t.id=? AND t.phase=? AND t.version=? AND (t.provision_deadline_ms IS NULL OR t.provision_deadline_ms>c.now_ms)
                AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>=?
                AND COALESCE(${delegatedAuthorityUntilSql("t.id")},9223372036854775807)>c.now_ms)
            AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(operations.result_json,'{}'),'$.createEffects') e WHERE ${unknownCreateState})
            AND (controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1) OR (json_extract(intent_json,'$.executionMode')='simulator' AND NOT EXISTS(SELECT 1 FROM installations)))`,
        params: [
          starts,
          JSON.stringify(receipt),
          starts,
          operationId,
          token,
          operationVersion,
          claimBy,
          expires,
          ticket.ticketId,
          ticket.from,
          ticket.expectedVersion,
          renewUntil,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET observed_state='running',manifest_complete=1,manifest_id=?,manifest_revision=1,actual_resources_json=?,cleanup_status='running',version=version+1,updated_at_ms=? WHERE id=? AND generation=? AND control_version=? AND desired_state='present' AND resolved_provision_contract_id=?",
        params: [
          receipt.manifestId,
          JSON.stringify({
            executionMode: input.executionMode,
            offlineLeaseEnforcement: "unsupported",
            receipt,
            manifestHash: receipt.manifestHash,
            objects,
          }),
          starts,
          allocationId,
          generation,
          controlVersion,
          contractId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE leases SET state='active',starts_at_ms=?,claim_by_ms=?,expires_at_ms=?,renew_until_ms=?,version=version+1,updated_at_ms=? WHERE ticket_id=? AND generation=? AND state='pending' AND version=1",
        params: [
          starts,
          claimBy,
          expires,
          renewUntil,
          starts,
          ticketId,
          generation,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE capacity_claims SET state='committed',version=version+1,updated_at_ms=? WHERE allocation_id=? AND state='reserved'",
        params: [starts, allocationId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE tickets SET phase=?,ready_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND phase=? AND version=?",
        params: [
          ticket.to,
          starts,
          starts,
          ticket.ticketId,
          ticket.from,
          ticket.expectedVersion,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.ready',?,? FROM tickets WHERE id=? AND phase='ready'",
        params: [
          starts,
          JSON.stringify({
            executionMode: input.executionMode,
            offlineLeaseEnforcement: "unsupported",
            manifestHash: receipt.manifestHash,
          }),
          ticketId,
        ],
      },
    ]);
  }

  /** Commits both root claims only after the managed VM and guest Engine are verified. */
  async completeInfrastructure(input: {
    claim: ProvisionCompletionClaim;
    token: string;
    receipt: ReadyReceipt;
    objects: readonly OwnedResource[];
    contractId: string;
    now: number;
  }): Promise<void> {
    const { claim, token, receipt, objects, contractId, now } = input;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE operations SET state='succeeded',result_json=json_patch(json_remove(COALESCE(result_json,'{}'),'$.code','$.diagnostic','$.reason'),json(?)),owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
          WHERE id=? AND owner_token=? AND version=? AND state='running'
            AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND (deadline_ms IS NULL OR deadline_ms>(SELECT now_ms FROM operation_clock))
            AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(operations.result_json,'{}'),'$.createEffects') e WHERE ${unknownCreateState})
            AND controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1)`,
        params: [
          now,
          JSON.stringify(receipt),
          now,
          claim.id,
          token,
          claim.version,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET observed_state='running',manifest_complete=1,manifest_id=?,manifest_revision=1,actual_resources_json=?,cleanup_status='running',version=version+1,updated_at_ms=? WHERE id=? AND purpose='infrastructure' AND generation=? AND control_version=? AND desired_state='present' AND resolved_provision_contract_id=? AND EXISTS(SELECT 1 FROM hyperv_ubuntu_bases b WHERE b.allocation_id=allocations.id AND b.release_requested_at_ms IS NULL)",
        params: [
          receipt.manifestId,
          JSON.stringify({
            executionMode: "hyperv",
            receipt,
            manifestHash: receipt.manifestHash,
            objects,
          }),
          now,
          claim.allocationId,
          claim.generation,
          claim.controlVersion,
          contractId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE capacity_claims SET state='committed',version=version+1,updated_at_ms=? WHERE allocation_id=? AND state='reserved'",
        params: [now, claim.allocationId],
        expectChanges: 2,
      },
    ]);
  }

  async finishCleanup(
    input: CleanupCompletion,
    ticket: TicketPhaseTransition<
      TicketLifecycleAction.ConfirmReturn,
      "releasing",
      "released"
    > | null,
    validation?: import("@hitchlet/contracts/internal").ImageValidationCleanupTransition,
  ): Promise<void> {
    const {
      operationId,
      allocationId,
      generation,
      ticketId,
      token,
      operationVersion,
      controlVersion,
      now,
    } = input;
    if ((ticket?.ticketId ?? null) !== ticketId) {
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Cleanup targets a different Ticket",
      );
    }
    if ((validation?.validationId ?? null) !== (input.validationId ?? null)) {
      throw new StorageError(
        "STORAGE_CAS_FAILED",
        "Cleanup targets a different image validation",
      );
    }
    const lostParent = input.cleanupEvidence.containment !== undefined;
    const evidenceJson = JSON.stringify(input.cleanupEvidence);
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: `${operationWriteClock}
          UPDATE operations SET state='succeeded',result_json=json_patch(json_remove(COALESCE(result_json,'{}'),'$.code','$.diagnostic','$.reason'),json(?)),owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=?
          WHERE id=? AND kind='allocation.cleanup' AND allocation_id=? AND generation=? AND control_version=?
            AND ${cleanupBranchReadySql}
            AND owner_token=? AND version=? AND state='running' AND locked_until_ms>(SELECT now_ms FROM operation_clock)
            AND NOT EXISTS(SELECT 1 FROM json_each(COALESCE(operations.result_json,'{}'),'$.createEffects') e WHERE ${unknownCreateState})
            AND (json_extract(${cleanupReturnIntentSql("operations")},'$.saveOperationId') IS NULL OR
              (json_type(result_json,'$.returnHandoff')='object'
                AND json_extract(result_json,'$.returnHandoff')=json_extract(?,'$.returnHandoff')))
            AND ${cleanupEpochCurrentSql}`,
        params: [
          now,
          evidenceJson,
          now,
          operationId,
          allocationId,
          generation,
          controlVersion,
          token,
          operationVersion,
          evidenceJson,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE operations SET state='cancelled',owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=? WHERE (allocation_id=? AND kind='allocation.provision' AND state IN ('unknown','failed')) OR (allocation_id=? AND kind='allocation.provision' AND state='running' AND locked_until_ms<=?)",
        params: [now, allocationId, allocationId, now],
      },
      {
        kind: "run",
        sql: "UPDATE managed_resources SET observed_state='absent' WHERE allocation_id=? AND ownership IN ('owned','reference')",
        params: [allocationId],
      },
      {
        kind: "run",
        sql: `UPDATE allocations SET observed_state='absent',cleanup_status='complete',access_secret_ref=CASE WHEN ?=1 OR ? IS NOT NULL THEN NULL ELSE access_secret_ref END,manifest_complete=CASE WHEN manifest_id IS NULL THEN 0 ELSE 1 END,version=version+1,updated_at_ms=? WHERE id=? AND generation=? AND desired_state='absent' AND control_version=? AND ticket_id IS ? AND image_validation_id IS ? AND (? IS NULL OR access_secret_ref IS ?) AND (?=0 OR (${retiredGuestAccessRevokedSql("allocations.id")} AND ${retiredGuestParentProofSql})) AND NOT EXISTS(SELECT 1 FROM checkout_storage_staged_replicas staged WHERE staged.allocation_id=allocations.id AND staged.generation=allocations.generation AND staged.cleanup_json IS NULL) AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.allocation_id=allocations.id AND o.kind='allocation.provision' AND ((${requiresCreateJournalSql("o.intent_json", "o.result_json")} AND o.attempt_count>0 AND COALESCE(json_extract(o.result_json,'$.createJournalVersion'),0)<>1) OR EXISTS(SELECT 1 FROM json_each(COALESCE(o.result_json,'{}'),'$.createEffects') e WHERE ${unknownCreateState})))`,
        params: [
          lostParent ? 1 : 0,
          input.retiredAccessSecretRef ?? null,
          now,
          allocationId,
          generation,
          controlVersion,
          ticketId,
          input.validationId ?? null,
          input.retiredAccessSecretRef ?? null,
          input.retiredAccessSecretRef ?? null,
          lostParent ? 1 : 0,
          JSON.stringify(input.cleanupEvidence.containment ?? null),
          this.executionPolicyJson,
        ],
        expectChanges: 1,
      },
      restoreRecoveredComputeCapacity(allocationId, now),
      {
        kind: "run",
        sql: `UPDATE capacity_claims SET state='released',released_at_ms=?,version=version+1,updated_at_ms=? WHERE allocation_id=? AND state<>'released' AND NOT ${retainedVmStageClaimSql("capacity_claims")}`,
        params: [now, now, allocationId],
      },
      {
        kind: "run",
        sql: "UPDATE leases SET state='revoked',revoked_at_ms=?,version=version+1,updated_at_ms=? WHERE ticket_id=? AND state='revoking'",
        params: [now, now, ticketId],
      },
      ...(validation
        ? [
            {
              kind: "run" as const,
              sql: "UPDATE image_validations SET state=?,test_outcome=?,cleanup_status='complete',report_id=id,finished_at_ms=?,version=version+1,checks_json=json_set(checks_json,'$.scheduler','complete','$.cleanupEvidence',json(?)),updated_at_ms=? WHERE id=? AND state='releasing' AND version=?",
              params: [
                validation.terminalState,
                validation.testOutcome,
                now,
                JSON.stringify({ ...input.cleanupEvidence, operationId }),
                now,
                validation.validationId,
                validation.expectedVersion,
              ],
              expectChanges: 1,
            },
          ]
        : ticket === null
          ? []
          : [
              {
                kind: "run" as const,
                sql: "UPDATE tickets SET phase=?,cleanup_status='complete',released_at_ms=?,version=version+1,updated_at_ms=? WHERE id=? AND phase=? AND version=?",
                params: [
                  ticket.to,
                  now,
                  now,
                  ticket.ticketId,
                  ticket.from,
                  ticket.expectedVersion,
                ],
                expectChanges: 1,
              },
            ]),
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) SELECT 'ticket',id,version,'ticket.released',?,? FROM tickets WHERE id=? AND phase='released'",
        params: [now, JSON.stringify({ cleanup: "complete" }), ticketId],
      },
    ]);
  }

  async deferOperation(input: {
    operationId: string;
    allocationId: string;
    ticketId: string | null;
    validationId?: string;
    controlVersion: number;
    token: string;
    operationVersion: number;
    now: number;
    decision: OperationDeferral;
    dockerRecovery?: DockerProvisionRecovery;
    firstExecutionFailure?: ExecutionFailure &
      Readonly<{
        operationId: string;
        runtimeOperationId?: string;
        observedAtMs: number;
        attempt: number;
        operation: "provision" | "cleanup";
      }>;
  }): Promise<void> {
    const {
      operationId,
      allocationId,
      ticketId,
      token,
      operationVersion,
      now,
      decision,
      dockerRecovery,
    } = input;
    const cleanupId = dockerRecovery?.cleanupId;
    await this.db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE operations SET state=?,result_json=json_patch(COALESCE(result_json,'{}'),json(?)),next_check_at_ms=?,owner_token=NULL,locked_until_ms=NULL,version=version+1,updated_at_ms=? WHERE id=? AND owner_token=? AND version=? AND (controller_epoch=(SELECT controller_epoch FROM installations WHERE singleton=1) OR (json_extract(intent_json,'$.executionMode')='simulator' AND NOT EXISTS(SELECT 1 FROM installations)))",
        params: [
          cleanupId ? "cancelled" : decision.state,
          JSON.stringify({
            code: cleanupId ? "provision_failed" : "operation_pending",
            diagnostic: decision.diagnostic,
            ...(dockerRecovery
              ? {
                  awaitedDockerReadiness: null,
                  awaitedContainerHealthcheck: null,
                  restartExistingDocker: cleanupId ? null : true,
                  dockerRestartAttempts: dockerRecovery.restartAttempts,
                }
              : decision.readinessPending
                ? { awaitedDockerReadiness: true, restartExistingDocker: null }
                : {}),
            ...(input.firstExecutionFailure
              ? { firstExecutionFailure: input.firstExecutionFailure }
              : {}),
          }),
          decision.nextCheckAtMs,
          now,
          operationId,
          token,
          operationVersion,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET observed_state='unknown',cleanup_status=CASE WHEN desired_state='absent' THEN 'blocked' ELSE cleanup_status END,version=version+1,updated_at_ms=? WHERE id=? AND control_version=? AND cleanup_status<>'complete'",
        params: [now, allocationId, input.controlVersion],
      },
      {
        kind: "run",
        sql: `UPDATE image_validations SET cleanup_status=CASE WHEN state='releasing' THEN 'blocked' ELSE cleanup_status END,checks_json=CASE WHEN ? IS NULL THEN checks_json ELSE json_set(checks_json,'$.firstExecutionFailure',COALESCE(json_extract(checks_json,'$.firstExecutionFailure'),json(?))) END,version=version+1,updated_at_ms=?
          WHERE id=? AND state IN ('running','releasing')
            AND EXISTS(SELECT 1 FROM allocations a WHERE a.id=? AND a.image_validation_id=image_validations.id AND a.control_version=? AND a.cleanup_status<>'complete')`,
        params: [
          input.firstExecutionFailure
            ? JSON.stringify(input.firstExecutionFailure)
            : null,
          input.firstExecutionFailure
            ? JSON.stringify(input.firstExecutionFailure)
            : null,
          now,
          input.validationId ?? null,
          allocationId,
          input.controlVersion,
        ],
      },
      {
        kind: "run",
        sql: `UPDATE tickets SET cleanup_status=CASE WHEN phase='releasing' THEN 'blocked' ELSE cleanup_status END,version=version+1,updated_at_ms=?
          WHERE id=? AND phase IN ('provisioning','releasing')
            AND EXISTS(SELECT 1 FROM allocations a WHERE a.id=? AND a.ticket_id=tickets.id AND a.control_version=? AND a.cleanup_status<>'complete')`,
        params: [now, ticketId, allocationId, input.controlVersion],
      },
      ...(dockerRecovery && ticketId
        ? [
            {
              kind: "run" as const,
              sql: `INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json)
          SELECT 'ticket',t.id,t.version,'ticket.container_recovery',t.consumer_id,?,json(?)
          FROM tickets t JOIN allocations a ON a.ticket_id=t.id
          WHERE t.id=? AND t.phase='provisioning' AND a.id=? AND a.desired_state='present' AND a.control_version=?`,
              params: [
                now,
                JSON.stringify({
                  operationId,
                  allocationId,
                  diagnostic: decision.diagnostic,
                  failure: dockerRecovery.detail,
                  attempt: dockerRecovery.restartAttempts,
                  outcome: cleanupId
                    ? "returning"
                    : dockerRecovery.retryAtMs === null
                      ? "deadline"
                      : "retry_scheduled",
                  retryAt:
                    dockerRecovery.retryAtMs === null
                      ? null
                      : new Date(dockerRecovery.retryAtMs).toISOString(),
                  backoffMs:
                    dockerRecovery.retryAtMs === null
                      ? null
                      : dockerRecovery.retryAtMs - now,
                }),
                ticketId,
                allocationId,
                input.controlVersion,
              ],
              expectChanges: 1,
            },
          ]
        : []),
      ...(cleanupId && ticketId
        ? [
            {
              kind: "run" as const,
              sql: `UPDATE tickets SET phase='releasing',terminal_reason='provision_failed',cleanup_status='pending',
          termination_requested_at_ms=?,version=version+1,updated_at_ms=?
          WHERE id=? AND phase='provisioning'`,
              params: [now, now, ticketId],
              expectChanges: 1,
            },
            ...allocatedTerminationEffects({
              ticketId,
              cleanupId,
              now,
              reason: "provision_failed",
              expectedControlVersion: input.controlVersion,
              requestHash: createHash("sha256")
                .update(`${operationId}:provision_failed`)
                .digest("hex"),
            }),
          ]
        : []),
    ]);
  }
}

function safeObservationReason(reason: string | null | undefined): string {
  return reason && /^[a-z][a-z0-9_]{0,63}$/.test(reason)
    ? reason
    : "integrity_observation_failed";
}

function isStoredObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
