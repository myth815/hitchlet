import { createHash, randomUUID } from "node:crypto";
import type { Statement } from "../protocol.js";

export const availableVmAdoptionDevice = `
  source.source='local' AND source.id<>m.id
  AND source.host_os=m.host_os AND source.architecture=m.architecture
  AND device.host_identity IS NOT NULL AND device.device_credential_hash IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=source.id)
  AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.machine_id=source.id)
  AND NOT EXISTS(SELECT 1 FROM allocations a WHERE a.machine_id=source.id)
  AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.machine_id=source.id)
  AND NOT EXISTS(SELECT 1 FROM agents a WHERE a.machine_id=source.id)
  AND NOT EXISTS(SELECT 1 FROM holds h WHERE h.machine_id=source.id)
  AND NOT EXISTS(SELECT 1 FROM provider_connection_revisions r WHERE r.endpoint_ref='device://'||device.id)
  AND NOT EXISTS(SELECT 1 FROM engine_installations ei WHERE ei.enrollment_id=device.id)
`;

const replaceableLegacyEnrollment = `legacy.device_credential_hash IS NULL
  AND legacy.host_identity IS NOT NULL
  AND json_type(legacy.attachment_json,'$.account')='object'
  AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.enrollment_id=legacy.id)
  AND NOT EXISTS(SELECT 1 FROM provider_connection_revisions old
    JOIN provider_connections connection ON connection.current_revision_id=old.id AND connection.enabled=1
    WHERE old.provider_endpoint_id=legacy.id AND json_extract(old.config_json,'$.transport')='ssh')
  AND NOT EXISTS(SELECT 1 FROM provider_connection_revisions old
    JOIN operations p ON p.connection_revision_id=old.id AND p.kind='allocation.provision'
    JOIN allocations a ON a.id=p.allocation_id AND a.cleanup_status<>'complete'
    WHERE old.provider_endpoint_id=legacy.id AND json_extract(old.config_json,'$.transport')='ssh')`;

export const availableLegacyVmHandoff = `NOT EXISTS(SELECT 1 FROM host_enrollments legacy
  WHERE legacy.machine_id=m.id AND NOT (${replaceableLegacyEnrollment}))`;

export const vmDeviceAdoptionCandidateSql = `
  FROM provider_connections c
  JOIN provider_connection_revisions r ON r.id=c.current_revision_id AND r.connection_id=c.id
    AND r.verified_runtime_identity_id=c.runtime_identity_id
  JOIN runtime_identities ri ON ri.id=c.runtime_identity_id
  JOIN installations i ON i.singleton=1
  JOIN nodes owner ON owner.provider_connection_id=c.id AND owner.runtime_identity_id=c.runtime_identity_id
  JOIN machines m ON m.id=owner.machine_id AND m.id=?
  JOIN host_enrollments device ON device.id=?
    AND device.host_identity IS NOT NULL AND device.device_credential_hash IS NOT NULL
  JOIN machines source ON source.id=device.machine_id
  WHERE c.id=? AND c.enabled=1 AND m.source='local'
    AND ((c.backend_kind='tart' AND m.host_os='macos') OR (c.backend_kind='hyperv' AND m.host_os='windows'))
    AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=m.id)
    AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.provider_connection_id=c.id AND n.machine_id<>m.id)
    AND (
      (source.id=m.id AND r.endpoint_ref='device://'||device.id)
      OR (r.endpoint_ref NOT LIKE 'device://%'
        AND ${availableLegacyVmHandoff}
        AND ${availableVmAdoptionDevice})
    )
`;

export const vmWitnessSelectSql = `
  SELECT a.id AS allocationId,o.id AS operationId,o.connection_revision_id AS connectionRevisionId,
      item.provider_id AS nativeId,a.purpose,a.generation,
      a.control_version AS controlVersion,i.controller_epoch AS controllerEpoch
  FROM nodes n JOIN allocations a ON a.node_id=n.id AND a.runtime_identity_id=n.runtime_identity_id
  LEFT JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' AND o.generation=a.generation
  LEFT JOIN managed_resources item ON item.allocation_id=a.id AND item.generation=a.generation
    AND item.kind='vm' AND item.ownership='owned' AND item.observed_state='present' AND item.provider_id IS NOT NULL
  JOIN installations i ON i.singleton=1
  WHERE n.provider_connection_id=?
`;

export const vmAdoptionWitnessesSql = `
  ${vmWitnessSelectSql} AND a.desired_state IN ('present','stopped')
    AND a.observed_state IN ('running','stopped') AND a.cleanup_status<>'complete'
  ORDER BY a.id,item.id
`;

export function vmWitnessesStillCurrent(witnessesSql: string): string {
  return `AND NOT EXISTS(
          SELECT 1 FROM (${witnessesSql}) current
          WHERE NOT EXISTS(
            SELECT 1 FROM json_each(?) verified
            WHERE json_extract(verified.value,'$.allocationId')=current.allocationId
              AND json_extract(verified.value,'$.operationId')=current.operationId
              AND json_extract(verified.value,'$.connectionRevisionId')=current.connectionRevisionId
              AND json_extract(verified.value,'$.nativeId')=current.nativeId
              AND json_extract(verified.value,'$.generation')=current.generation
              AND json_extract(verified.value,'$.controlVersion')=current.controlVersion
              AND json_extract(verified.value,'$.controllerEpoch')=current.controllerEpoch
          )
        )`;
}

export type VmBindingWitness = {
  allocationId: string;
  operationId: string;
  connectionRevisionId: string;
  nativeId: string;
  generation: number;
  controlVersion: number;
  controllerEpoch: number;
};

export type VmDeviceAdoption = {
  machineId: string;
  sourceMachineId: string;
  consumerId: string;
  requestId: string;
  witnesses: readonly VmBindingWitness[];
};

/** Keeps the verified device identity and consolidates only an unused provisional machine. */
export function adoptVmDeviceStatements(
  adoption: VmDeviceAdoption,
  connectionId: string,
  originalRevision: string,
  enrollmentId: string,
  now: number,
): Statement[] {
  const { machineId, sourceMachineId, consumerId, requestId } = adoption;
  const handoffId = randomUUID();
  return [
    {
      kind: "run",
      sql: `INSERT INTO operations(id,machine_id,machine_epoch,controller_epoch,kind,step_key,dedup_key,request_hash,
        intent_json,result_json,next_check_at_ms,created_at_ms,updated_at_ms)
        SELECT ?,m.id,m.machine_epoch,i.controller_epoch,'host.legacy_ssh_handoff','clear-old-ssh',?,?,
          json_object('legacyEnrollmentId',legacy.id,'deviceEnrollmentId',?),
          json_object('phase','waiting'),?,?,?
        FROM machines m JOIN installations i ON i.singleton=1
        JOIN host_enrollments legacy ON legacy.machine_id=m.id
        WHERE m.id=? AND ${replaceableLegacyEnrollment}
        AND EXISTS(SELECT 1 ${vmDeviceAdoptionCandidateSql} AND r.id=? AND source.id=?)`,
      params: [
        handoffId,
        "legacy-ssh-handoff:" + handoffId,
        createHash("sha256").update(enrollmentId).digest("hex"),
        enrollmentId,
        now,
        now,
        now,
        machineId,
        machineId,
        enrollmentId,
        connectionId,
        originalRevision,
        sourceMachineId,
      ],
    },
    {
      kind: "run",
      sql: `UPDATE host_enrollments SET machine_id=NULL WHERE machine_id=? AND id=(
        SELECT json_extract(intent_json,'$.legacyEnrollmentId') FROM operations WHERE id=?)`,
      params: [machineId, handoffId],
    },
    {
      kind: "run",
      sql: `UPDATE host_enrollments SET machine_id=? WHERE id=? AND machine_id=?
        AND EXISTS(SELECT 1 ${vmDeviceAdoptionCandidateSql} AND r.id=? AND source.id=?)
        ${vmWitnessesStillCurrent(vmAdoptionWitnessesSql)}`,
      params: [
        machineId,
        enrollmentId,
        sourceMachineId,
        machineId,
        enrollmentId,
        connectionId,
        originalRevision,
        sourceMachineId,
        connectionId,
        JSON.stringify(adoption.witnesses),
      ],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: `INSERT INTO system_profiles(scope,resource_id,enabled,interval_seconds,release_json,
          revision,latest_at_ms,process_id,failure)
        SELECT scope,?,enabled,interval_seconds,release_json,revision,latest_at_ms,process_id,failure
        FROM system_profiles WHERE scope='host' AND resource_id=?
        ON CONFLICT(scope,resource_id) DO NOTHING`,
      params: [machineId, sourceMachineId],
    },
    {
      kind: "run",
      sql: `INSERT INTO system_profile_samples(scope,resource_id,stream_id,uptime_ms,at_ms,sample_json)
        SELECT scope,?,stream_id,uptime_ms,at_ms,sample_json
        FROM system_profile_samples WHERE scope='host' AND resource_id=?
        ON CONFLICT(scope,resource_id,stream_id,uptime_ms) DO NOTHING`,
      params: [machineId, sourceMachineId],
    },
    {
      kind: "run",
      sql: "DELETE FROM system_profiles WHERE scope='host' AND resource_id=?",
      params: [sourceMachineId],
    },
    {
      kind: "run",
      sql: "DELETE FROM capacity_pools WHERE machine_id=?",
      params: [sourceMachineId],
    },
    {
      kind: "run",
      sql: "DELETE FROM machines WHERE id=?",
      params: [sourceMachineId],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: `INSERT INTO audit_entries(actor_type,actor_id,action,target_type,target_id,request_id,occurred_at_ms,safe_details_json)
        VALUES('consumer',?,'host.vm_device_adopted','machine',?,?,?,json_object('sourceMachineId',?,'connectionId',?))`,
      params: [
        consumerId,
        machineId,
        requestId,
        now,
        sourceMachineId,
        connectionId,
      ],
    },
  ];
}
