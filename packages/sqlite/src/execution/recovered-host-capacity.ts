import type { Statement } from "../protocol.js";
import { deviceDockerReplacementBindingsSql } from "./recovered-docker.js";
import { replacementVmBindingsSql } from "./recovered-vm.js";

// A claim stays on the archived pool. Charge the replacement pool for the same
// physical reservation until the original operation proves cleanup.
export const retainedHostClaimsSql = `
  SELECT e.id AS enrollment_id,c.allocation_id,c.cpu_millis,c.memory_mib,NULL AS transfer_revision_id
  FROM host_retirements retired
  JOIN host_enrollments e ON e.host_identity=retired.host_identity
  JOIN capacity_pools p ON p.machine_id=retired.machine_id AND p.parent_allocation_id IS NULL
  JOIN capacity_claims c ON c.pool_id=p.id AND c.state<>'released'
  WHERE retired.mode='force' AND retired.retired_at_ms IS NOT NULL
  UNION ALL
  SELECT DISTINCT d.enrollment_id,c.allocation_id,c.cpu_millis,c.memory_mib,d.revision_id
  FROM (
    SELECT machine_id,runtime_identity_id,revision_id,enrollment_id FROM (${deviceDockerReplacementBindingsSql})
    UNION ALL
    SELECT machine_id,runtime_identity_id,revision_id,enrollment_id FROM (${replacementVmBindingsSql})
  ) d
  JOIN host_retirements retired ON retired.machine_id=d.machine_id
  JOIN host_enrollments e ON e.id=d.enrollment_id AND e.host_identity<>retired.host_identity
  JOIN capacity_pools p ON p.machine_id=d.machine_id AND p.parent_allocation_id IS NULL
  JOIN capacity_claims c ON c.pool_id=p.id AND c.state<>'released'
  JOIN allocations a ON a.id=c.allocation_id AND a.runtime_identity_id=d.runtime_identity_id
`;

export function debitRecoveredHostCapacity(
  enrollmentId: string,
  now: number,
  revisionId?: string,
): Statement {
  return {
    kind: "run",
    sql: `WITH held AS (${retainedHostClaimsSql}), debt AS (
        SELECT sum(cpu_millis) AS cpu,sum(memory_mib) AS memory
        FROM held WHERE enrollment_id=?
          ${revisionId === undefined ? "HAVING count(*)>0" : "HAVING max(transfer_revision_id=?)=1"}
      ), available AS (
        SELECT e.machine_id,e.recovery_cpu_millis-debt.cpu AS cpu,
          e.recovery_memory_mib-debt.memory AS memory
        FROM host_enrollments e CROSS JOIN debt WHERE e.id=?
      )
      UPDATE capacity_pools AS p
      SET total_cpu_millis=min(p.total_cpu_millis,max(p.system_cpu_millis,available.cpu)),
          total_memory_mib=min(p.total_memory_mib,max(p.system_memory_mib,available.memory)),version=p.version+1,updated_at_ms=?
      FROM available WHERE available.machine_id=p.machine_id AND p.parent_allocation_id IS NULL
        AND (p.total_cpu_millis>max(p.system_cpu_millis,available.cpu)
          OR p.total_memory_mib>max(p.system_memory_mib,available.memory))`,
    params:
      revisionId === undefined
        ? [enrollmentId, enrollmentId, now]
        : [enrollmentId, revisionId, enrollmentId, now],
  };
}
