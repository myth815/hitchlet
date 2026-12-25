import type { EnergySnapshot, PowerIntent } from "@hitchlet/power-control";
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
