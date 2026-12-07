import {
  MaintenanceHoldReceiptSchema,
  type MaintenanceHoldReceipt,
} from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type {
  MaintenanceHoldStore,
  HoldAcquireWrite,
  HoldReleaseWrite,
} from "@hitchlet/maintenance";
import type { Storage } from "../index.js";
import {
  collaboratorMaintenanceHoldMarker as marker,
  loadMachineAdmission,
  machineAdmissionFence,
} from "../tickets/machine-admission.js";
import type { Statement } from "../protocol.js";
import { PowerExecutionStore } from "./power-execution-store.js";

type HoldRow = {
  id: string;
  machine_id: string;
  reason: string;
  created_by_consumer_id: string | null;
  created_at_ms: number | bigint;
  expires_at_ms: number | bigint | null;
  released_at_ms: number | bigint | null;
};
/** SQLite persistence for collaborator maintenance holds and their joint power-state updates. */
export class SQLiteMaintenanceHoldStore implements MaintenanceHoldStore {
  private readonly powerWrites: PowerExecutionStore;

  /**
   * Binds the store to the same SQLite ledger used by power operations.
   * @param db - Open installation storage.
   */
  constructor(private readonly db: Storage) {
    this.powerWrites = new PowerExecutionStore(db);
  }

  private isManaged(row: HoldRow | undefined): row is HoldRow {
    return (
      !!row &&
      row.reason.startsWith(marker(row.id)) &&
      row.expires_at_ms === null
    );
  }
  private project(row: HoldRow): MaintenanceHoldReceipt {
    return MaintenanceHoldReceiptSchema.parse({
      id: row.id,
      machineId: row.machine_id,
      reason: row.reason.slice(marker(row.id).length),
      createdByConsumerId: row.created_by_consumer_id,
      createdAtMs: Number(row.created_at_ms),
      expiresAtMs: null,
      releasedAtMs:
        row.released_at_ms === null ? null : Number(row.released_at_ms),
      state: row.released_at_ms === null ? "active" : "released",
    });
  }
  /**
   * Loads an accepted collaborator hold by its requested identity.
   * @param id - Existing hold identity.
   * @returns Current receipt when the identifier belongs to a managed maintenance hold.
   */
  async get(id: string): Promise<MaintenanceHoldReceipt | undefined> {
    const row = await this.db.get<HoldRow>(
      "SELECT id,machine_id,reason,created_by_consumer_id,created_at_ms,expires_at_ms,released_at_ms FROM holds WHERE id=? AND kind='manual'",
      [id],
    );
    return this.isManaged(row) ? this.project(row) : undefined;
  }

  /**
   * Checks whether the consumer still has access to a node on the machine.
   * @param consumerId - Authenticated consumer.
   * @param machineId - Machine selected for maintenance.
   * @returns True when the current grant includes the machine.
   */
  async hasMachineGrant(
    consumerId: string,
    machineId: string,
  ): Promise<boolean> {
    const row = await this.db.get<{ allowed: number }>(
      "SELECT EXISTS(SELECT 1 FROM consumers c JOIN nodes n ON n.machine_id=? WHERE c.id=? AND c.status='active' AND (json_extract(c.authorization_json,'$.nodeIds')='all' OR EXISTS(SELECT 1 FROM json_each(c.authorization_json,'$.nodeIds') g WHERE g.value=n.id))) AS allowed",
      [machineId, consumerId],
    );
    return Number(row?.allowed) === 1;
  }

  /**
   * Lists active maintenance holds for one authenticated owner and machine.
   * @param machineId - Machine selected for maintenance.
   * @param consumerId - Owner of the active holds.
   * @returns Active hold receipts in issuance order.
   */
  async list(
    machineId: string,
    consumerId: string,
  ): Promise<readonly MaintenanceHoldReceipt[]> {
    const rows = await this.db.all<HoldRow>(
      "SELECT id,machine_id,reason,created_by_consumer_id,created_at_ms,expires_at_ms,released_at_ms FROM holds WHERE machine_id=? AND kind='manual' AND created_by_consumer_id=? AND released_at_ms IS NULL AND substr(reason,1,?)=? ORDER BY created_at_ms,id",
      [
        machineId,
        consumerId,
        "[collaborator-maintenance:".length,
        "[collaborator-maintenance:",
      ],
    );
    return rows
      .filter((row) => this.isManaged(row))
      .map((row) => this.project(row));
  }

  /**
   * Saves the hold, current grant fence and its audit record in one transaction.
   * @param input - Authorized acquire intent and Controller clock.
   */
  async acquire(input: HoldAcquireWrite): Promise<void> {
    const now = input.now;
    const snapshot = await loadMachineAdmission(this.db, input.machineId, now);
    const statements: Statement[] = [
      machineAdmissionFence(snapshot),
      {
        kind: "run",
        sql: `INSERT INTO holds(id,machine_id,kind,reason,created_by_consumer_id,created_at_ms,expires_at_ms)
          SELECT ?,?,'manual',?,?,?,NULL
          WHERE EXISTS(SELECT 1 FROM machines m WHERE m.id=? AND m.power_lifecycle NOT IN('shutdown_requested','off_expected','waking','unknown') AND (m.admission<>'draining' OR EXISTS(SELECT 1 FROM operations d WHERE d.machine_id=m.id AND d.kind='power.execution' AND d.state='running' AND json_extract(d.result_json,'$.phase') IN('draining','prepared'))))
          AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.machine_id=? AND o.kind='power.execution' AND (o.state IN('planned','unknown') OR (o.state='running' AND COALESCE(json_extract(o.result_json,'$.phase') NOT IN('idle','draining','prepared'),1))))
          AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=? AND c.status='active' AND (json_extract(c.authorization_json,'$.nodeIds')='all' OR EXISTS(SELECT 1 FROM nodes n JOIN json_each(c.authorization_json,'$.nodeIds') g ON g.value=n.id WHERE n.machine_id=?)))`,
        params: [
          input.holdId,
          input.machineId,
          `${marker(input.holdId)}${input.reason}`,
          input.consumerId,
          now,
          input.machineId,
          input.machineId,
          input.consumerId,
          input.machineId,
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'machine.maintenance_hold_acquired','machine',?,?,?,?)",
        params: [
          input.consumerId,
          input.machineId,
          input.requestId,
          now,
          JSON.stringify({ holdId: input.holdId, reason: input.reason }),
        ],
      },
    ];
    await this.commit(statements);
  }

  /**
   * Releases the hold and invalidates the associated idle power decision atomically.
   * @param input - Authorized release intent and associated power change.
   */
  async release(input: HoldReleaseWrite): Promise<void> {
    const now = input.now;
    const snapshot = await loadMachineAdmission(this.db, input.machineId, now);
    const statements: Statement[] = [
      machineAdmissionFence(snapshot),
      {
        kind: "run",
        sql: "UPDATE holds SET released_at_ms=? WHERE id=? AND machine_id=? AND kind='manual' AND created_by_consumer_id=? AND released_at_ms IS NULL AND substr(reason,1,?)=? AND EXISTS(SELECT 1 FROM consumers c WHERE c.id=holds.created_by_consumer_id AND c.status='active')",
        params: [
          now,
          input.holdId,
          input.machineId,
          input.consumerId,
          marker(input.holdId).length,
          marker(input.holdId),
        ],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: "INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json) VALUES('consumer',?,'machine.maintenance_hold_released','machine',?,?,?,?)",
        params: [
          input.consumerId,
          input.machineId,
          input.requestId,
          now,
          JSON.stringify({ holdId: input.holdId }),
        ],
      },
    ];
    this.powerWrites.appendMaintenanceHoldRelease(
      statements,
      input.invalidation,
    );
    await this.commit(statements);
  }

  /**
   * Translates a SQLite conflict while preserving unrelated storage failures.
   * @param statements - Related statements sharing the same write lock.
   */
  private async commit(statements: readonly Statement[]): Promise<void> {
    try {
      await this.db.batchTransaction(statements);
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        ["STORAGE_CAS_FAILED", "STORAGE_CONSTRAINT"].includes(
          String(error.code),
        )
      )
        throw new ApplicationError("conflict");
      throw error;
    }
  }
}
