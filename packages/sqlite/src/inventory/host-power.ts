import { sqliteCurrentTimeMs } from "../transaction-clock.js";

/** Reuse the Inventory decision, including at the final write inside the SQLite worker. */
export function hostAvailableSql(
  alias: string,
  clock = sqliteCurrentTimeMs,
): string {
  return `(${alias}.power_review_id IS NULL AND hitchlet_host_allows_delivery(${alias}.power_lifecycle,${alias}.observed_power,
 (SELECT coalesce(e.device_live_seen_at_ms,-1) FROM host_enrollments e WHERE e.machine_id=${alias}.id AND e.device_credential_hash IS NOT NULL),${clock})=1
 AND NOT EXISTS(SELECT 1 FROM operations power WHERE power.machine_id=${alias}.id AND power.kind='environment.power' AND power.state IN('planned','running','unknown')))`;
}

/** An engine qualification cannot change the owner's power intent or re-enable an enrolled host. */
const uninitialized = `power_lifecycle='unknown' AND NOT EXISTS(SELECT 1 FROM host_enrollments WHERE machine_id=machines.id AND device_credential_hash IS NOT NULL)`;
export const qualifyMachineSql = `UPDATE machines SET
 admission=CASE WHEN ${uninitialized} THEN 'enabled' ELSE admission END,
 desired_power=CASE WHEN ${uninitialized} THEN 'on' ELSE desired_power END,
 observed_power=CASE WHEN ${uninitialized} THEN 'on' ELSE observed_power END,
 power_lifecycle=CASE WHEN ${uninitialized} THEN 'idle' ELSE power_lifecycle END,
 version=version+1,updated_at_ms=?
 WHERE id=? AND admission IN('disabled','enabled') AND power_lifecycle IN ('idle','unknown')
 AND power_review_id IS NULL
 AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.machine_id=machines.id AND o.kind='environment.power' AND o.state IN('planned','running','unknown'))`;
