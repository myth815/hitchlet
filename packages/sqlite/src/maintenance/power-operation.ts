import type { EnergySnapshot, PowerIntent } from "@hitchlet/power-control";
import { randomUUID } from "node:crypto";
import type { Storage } from "../index.js";
import { hash } from "../admin-row-values.js";

/** Queue a power action for the existing device power worker. */
export function plannedPowerOperation(
  id: string,
  target: Pick<EnergySnapshot, "id" | "epoch" | "now">,
  intent: PowerIntent,
) {
  const json = JSON.stringify(intent);
  return {
    kind: "run" as const,
    sql: `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,next_check_at_ms,deadline_ms,created_at_ms,updated_at_ms)
      VALUES(?,?,?,(SELECT controller_epoch FROM installations WHERE singleton=1),'environment.power',?,?,'planned',?,?, '{}',?,?,?,?)
      ON CONFLICT DO NOTHING`,
    params: [
      id,
      target.id,
      target.epoch,
      intent.action,
      "power:" + id,
      hash(json),
      json,
      target.now,
      target.now + 120000,
      target.now,
      target.now,
    ],
  };
}

/** Reconcile a required reboot with the power ledger on the original boot. */
export async function saveVmRestart(
  db: Storage,
  operationId: string,
  owner: string,
  now: number,
  sql: string,
  params: (string | number)[],
) {
  const target = await db.get<{ id: string; epoch: bigint; boot: string }>(
    `SELECT m.id, m.machine_epoch AS epoch, e.device_boot_id AS boot
     FROM operations o LEFT JOIN nodes n ON n.id=o.node_id
     JOIN machines m ON m.id=coalesce(o.machine_id,n.machine_id)
     JOIN host_enrollments e ON e.machine_id=m.id AND e.id=json_extract(o.intent_json,'$.enrollmentId')
     WHERE o.id=? AND o.owner_token=? AND m.usage_mode='dedicated'
       AND (o.machine_epoch IS NULL OR o.machine_epoch=m.machine_epoch)
       AND e.device_boot_id=json_extract(o.intent_json,'$.restartBoot')
       AND NOT EXISTS (
         SELECT 1 FROM operations power
         WHERE power.kind='environment.power' AND power.machine_id=m.id
           AND (power.state IN ('planned','running','unknown') OR (
             power.attempt_count>0 AND power.step_key='restart'
             AND json_extract(power.intent_json,'$.boot')=e.device_boot_id
             AND (json_extract(power.intent_json,'$.vmEngineOperationId')=o.id
               OR power.created_at_ms>=o.created_at_ms)
           ))
       )`,
    [operationId, owner],
  );
  if (!target) {
    await db.run(sql, params);
    return;
  }
  await db.batchTransaction([
    { kind: "run", sql, params, expectChanges: 1 },
    plannedPowerOperation(
      randomUUID(),
      { id: target.id, epoch: Number(target.epoch), now },
      {
        action: "restart",
        origin: "vm_engine",
        boot: target.boot,
        vmEngineOperationId: operationId,
      },
    ),
  ]);
}
