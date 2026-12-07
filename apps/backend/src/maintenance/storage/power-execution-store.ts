import {
  PowerExecutionSchema,
  type PowerExecution,
} from "@hitchlet/contracts/admin";
import type { Storage } from "../../persistence/index.js";
import type { Statement } from "../../persistence/protocol.js";
import type {
  PowerExecutionEffect,
  PowerMachinePatch,
  PowerMaintenanceHoldReleaseEffect,
} from "@hitchlet/maintenance";
import {
  SQLitePowerStore,
  type PowerSnapshot,
  type PowerActor,
} from "./power-store.js";
import { ApplicationError } from "../../common/application-error.js";
import { sqliteCurrentTimeMs } from "@hitchlet/sqlite/execution";

export class PowerExecutionStore {
  readonly safety: SQLitePowerStore;
  constructor(readonly db: Storage) {
    this.safety = new SQLitePowerStore(db);
  }
  /** Qualification references outlive the bounded history shown in the GUI. */
  async get(machineId: string, id: string) {
    const row = await this.db.get<{ result_json: string }>(
      "SELECT result_json FROM operations WHERE id=? AND machine_id=? AND kind='power.execution'",
      [id, machineId],
    );
    return row
      ? PowerExecutionSchema.parse(JSON.parse(row.result_json))
      : undefined;
  }
  async list(machineId: string) {
    const rows = await this.db.all<{ result_json: string }>(
      "SELECT result_json FROM operations WHERE machine_id=? AND kind='power.execution' ORDER BY created_at_ms DESC,id DESC LIMIT 100",
      [machineId],
    );
    return rows.map((r) =>
      PowerExecutionSchema.parse(JSON.parse(r.result_json)),
    );
  }
  async active() {
    const rows = await this.db.all<{ result_json: string }>(
      "SELECT result_json FROM operations WHERE kind='power.execution' AND state IN ('planned','running','unknown') ORDER BY created_at_ms LIMIT 64",
    );
    return rows.map((r) =>
      PowerExecutionSchema.parse(JSON.parse(r.result_json)),
    );
  }
  async write(
    s: PowerSnapshot,
    p: PowerExecution,
    previous: PowerExecution | null,
    extra: PowerExecutionEffect[] = [],
    actor: PowerActor = {
      operatorId: "controller",
      requestId: p.id,
      actorType: "controller",
    },
    validBeforeMs: number | null = null,
  ) {
    const terminal = ["ready", "cancelled", "manual"].includes(p.phase);
    const state = terminal
      ? p.phase === "ready"
        ? "succeeded"
        : "cancelled"
      : "running";
    try {
      await this.db.batchTransaction([
        ...this.safety.fences(s),
        previous
          ? {
              kind: "run",
              sql: `UPDATE operations SET result_json=?,state=?,version=version+1,updated_at_ms=?
                WHERE id=? AND version=? AND state='running' AND (? IS NULL OR max(?, ${sqliteCurrentTimeMs})<?)`,
              params: [
                JSON.stringify(p),
                state,
                p.updatedAtMs,
                p.id,
                previous.version,
                validBeforeMs,
                p.updatedAtMs,
                validBeforeMs,
              ],
              expectChanges: 1,
            }
          : {
              kind: "run",
              sql: "INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'power.execution',?,?,'running',?,?,?,?,?,?)",
              params: [
                p.id,
                p.machineId,
                p.machineEpoch,
                p.controllerEpoch,
                p.id,
                `power.execution:${p.id}`,
                p.bindingHash,
                JSON.stringify({
                  qualification: p.qualification,
                  guardHash: p.guardHash,
                }),
                JSON.stringify(p),
                p.updatedAtMs,
                p.createdAtMs,
                p.updatedAtMs,
              ],
            },
        ...this.effects(extra, p),
        {
          kind: "run",
          sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES('power_execution',?,?,'power.execution_updated',?,?)",
          params: [
            p.id,
            p.version,
            p.updatedAtMs,
            JSON.stringify({
              machineId: p.machineId,
              phase: p.phase,
              qualification: p.qualification,
              reasons: p.reasons,
            }),
          ],
        },
        {
          kind: "run",
          sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES(?,?,'power.execution_updated','machine',?,?,?,?)",
          params: [
            actor.actorType ?? "consumer",
            actor.operatorId,
            p.machineId,
            actor.requestId,
            p.updatedAtMs,
            JSON.stringify({
              cycleId: p.id,
              phase: p.phase,
              qualification: p.qualification,
            }),
          ],
        },
      ]);
    } catch (e) {
      if (
        e instanceof Error &&
        "code" in e &&
        ["STORAGE_CAS_FAILED", "STORAGE_CONSTRAINT"].includes(String(e.code))
      )
        throw new ApplicationError("conflict");
      throw e;
    }
  }

  private effects(
    effects: PowerExecutionEffect[],
    execution: PowerExecution,
  ): Statement[] {
    return effects.flatMap((effect) => {
      if (effect.type === "machine.patch")
        return this.machinePatch(execution, effect.patch);
      if (effect.type === "maintenance-hold.release-invalidates-idle-power")
        return this.maintenanceHoldReleaseStatements(effect);
      if (effect.type === "machine.begin-drain")
        return {
          kind: "run",
          sql: "UPDATE machines SET admission='draining',machine_epoch=machine_epoch+1,version=version+1,power_lifecycle='draining',power_cycle_id=?,power_transition_id=?,power_transition_deadline_ms=?,updated_at_ms=? WHERE id=? AND machine_epoch=? AND admission='enabled'",
          params: [
            effect.cycleId,
            effect.cycleId,
            effect.deadlineMs,
            execution.updatedAtMs,
            execution.machineId,
            execution.machineEpoch - 1,
          ],
          expectChanges: 1,
        };
      if (effect.type === "agent-command.enqueue-shutdown")
        return {
          kind: "run",
          sql: "INSERT INTO agent_commands(id,agent_id,operation_id,sequence,controller_epoch,machine_epoch,kind,payload_json,request_hash,state,not_after_ms,created_at_ms) VALUES(?,?,?,(SELECT COALESCE(MAX(sequence),0)+1 FROM agent_commands WHERE agent_id=?),?,?,'power.shutdown',?,?,'queued',?,?)",
          params: [
            effect.cycleId,
            effect.agentId,
            effect.cycleId,
            effect.agentId,
            effect.controllerEpoch,
            effect.machineEpoch,
            JSON.stringify({
              cycleId: effect.cycleId,
              guardHash: effect.guardHash,
            }),
            effect.requestHash,
            effect.deadlineMs,
            effect.createdAtMs,
          ],
        };
      return {
        kind: "run",
        sql: "INSERT INTO agent_receipts(id,command_id,agent_id,agent_boot_id,receipt_sequence,phase,request_hash,result_json,observed_at_ms,received_at_ms) VALUES(?,?,?,?,0,'accepted',?,?,?,?)",
        params: [
          effect.receiptId,
          effect.commandId,
          effect.agentId,
          effect.agentBootId,
          effect.requestHash,
          JSON.stringify(effect.result),
          effect.observedAtMs,
          effect.receivedAtMs,
        ],
      };
    });
  }

  appendMaintenanceHoldRelease(
    statements: Statement[],
    effect: PowerMaintenanceHoldReleaseEffect,
  ): void {
    statements.push(...this.maintenanceHoldReleaseStatements(effect));
  }

  private maintenanceHoldReleaseStatements(
    effect: PowerMaintenanceHoldReleaseEffect,
  ): Statement[] {
    return [
      {
        kind: "run",
        sql: "UPDATE operations SET result_json=json_set(result_json,'$.idleSinceMs',NULL,'$.conditionKey',?,'$.lastEvaluationAtMs',?,'$.updatedAtMs',?,'$.version',version+1),version=version+1,updated_at_ms=? WHERE machine_id=? AND kind='power.execution' AND state='running' AND json_extract(result_json,'$.phase')='idle'",
        params: [
          effect.conditionKey,
          effect.now,
          effect.now,
          effect.now,
          effect.machineId,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,consumer_id,occurred_at_ms,payload_json) SELECT 'power_execution',id,version,'power.execution_updated',?, ?,json_object('machineId',?,'phase','idle','qualification',json_extract(result_json,'$.qualification'),'reasons',json(json_extract(result_json,'$.reasons'))) FROM operations WHERE machine_id=? AND kind='power.execution' AND state='running' AND json_extract(result_json,'$.phase')='idle' AND json_extract(result_json,'$.conditionKey')=? AND updated_at_ms=?",
        params: [
          effect.consumerId,
          effect.now,
          effect.machineId,
          effect.machineId,
          effect.conditionKey,
          effect.now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) SELECT 'consumer',?,'power.execution_updated','machine',?,?,?,json_object('cycleId',id,'phase','idle','qualification',json_extract(result_json,'$.qualification'),'reason','Maintenance hold release restarted idle grace') FROM operations WHERE machine_id=? AND kind='power.execution' AND state='running' AND json_extract(result_json,'$.phase')='idle' AND json_extract(result_json,'$.conditionKey')=? AND updated_at_ms=?",
        params: [
          effect.consumerId,
          effect.machineId,
          effect.requestId,
          effect.now,
          effect.machineId,
          effect.conditionKey,
          effect.now,
        ],
      },
    ];
  }

  private machinePatch(
    execution: PowerExecution,
    patch: PowerMachinePatch,
  ): Statement {
    const columns: Array<[keyof PowerMachinePatch, string]> = [
      ["admission", "admission"],
      ["desiredPower", "desired_power"],
      ["observedPower", "observed_power"],
      ["lifecycle", "power_lifecycle"],
      ["powerCycleId", "power_cycle_id"],
      ["powerTransitionId", "power_transition_id"],
      ["powerTransitionDeadlineMs", "power_transition_deadline_ms"],
      ["wakeAttemptCount", "wake_attempt_count"],
      ["wakeNotBeforeMs", "wake_not_before_ms"],
      ["shutdownOperationId", "shutdown_operation_id"],
      ["acceptedShutdownReceiptId", "accepted_shutdown_receipt_id"],
      ["shutdownAcceptedAtMs", "shutdown_accepted_at_ms"],
    ];
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [key, column] of columns) {
      if (patch[key] !== undefined) {
        const value: PowerMachinePatch[keyof PowerMachinePatch] = patch[key];
        if (
          typeof value !== "string" &&
          typeof value !== "number" &&
          value !== null
        )
          throw new TypeError("Invalid power machine patch value");
        assignments.push(`${column}=?`);
        values.push(value);
      }
    }
    if (patch.incrementMachineEpoch)
      assignments.push("machine_epoch=machine_epoch+1");
    if (patch.incrementVersion) assignments.push("version=version+1");
    assignments.push("updated_at_ms=?");
    values.push(
      execution.updatedAtMs,
      execution.machineId,
      execution.machineEpoch,
    );
    return {
      kind: "run",
      sql: `UPDATE machines SET ${assignments.join(",")} WHERE id=? AND machine_epoch=?`,
      params: values,
      expectChanges: 1,
    };
  }
}
