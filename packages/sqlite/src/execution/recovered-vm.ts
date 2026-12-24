import { vmWitnessSelectSql } from "./vm-device-adoption.js";

const retiredVmBindingsSql = `
  SELECT retired.machine_id,retired.enrollment_id,retired.retired_at_ms,node.runtime_identity_id,
    node.backend_kind AS execution_mode,connection.id AS connection_id,min(node.name) AS name,
    revision.id AS revision_id,revision.provider_endpoint_id,revision.endpoint_ref,revision.verified_at_ms
  FROM host_retirements retired
  JOIN nodes node ON node.machine_id=retired.machine_id AND node.backend_kind IN ('tart','hyperv')
  JOIN provider_connections connection ON connection.id=node.provider_connection_id
    AND connection.backend_kind=node.backend_kind AND connection.runtime_identity_id=node.runtime_identity_id
    AND connection.enabled=0
  JOIN provider_connection_revisions revision ON revision.id=connection.current_revision_id
    AND revision.connection_id=connection.id AND revision.verified_runtime_identity_id=node.runtime_identity_id
  WHERE retired.mode='force' AND retired.retired_at_ms IS NOT NULL
    AND EXISTS(SELECT 1 FROM provider_connection_revisions prior
      WHERE prior.connection_id=connection.id AND prior.verified_runtime_identity_id=node.runtime_identity_id
        AND prior.provider_endpoint_id=retired.enrollment_id AND prior.endpoint_ref='device://'||retired.enrollment_id)
  GROUP BY retired.machine_id,connection.id
`;

export const replacementVmBindingsSql = `
  SELECT retired.machine_id,retired.runtime_identity_id,retired.execution_mode,retired.revision_id,
    device.id AS enrollment_id
  FROM (${retiredVmBindingsSql}) retired
  JOIN host_enrollments device ON device.id=retired.provider_endpoint_id
    AND device.machine_id<>retired.machine_id AND device.host_identity IS NOT NULL
    AND device.device_credential_hash IS NOT NULL
  WHERE retired.endpoint_ref='device://'||device.id
    AND retired.verified_at_ms>=retired.retired_at_ms
    AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.enrollment_id=device.id)
`;

export const recoveredVmBindingsSql = `
  SELECT machine_id,runtime_identity_id,execution_mode FROM (${replacementVmBindingsSql})
  UNION ALL
  SELECT retired.machine_id,retired.runtime_identity_id,retired.execution_mode
  FROM (${retiredVmBindingsSql}) retired
  JOIN host_enrollments device ON device.id=retired.enrollment_id AND device.machine_id=retired.machine_id
    AND device.device_credential_hash IS NOT NULL AND device.device_live_seen_at_ms>retired.retired_at_ms
  WHERE retired.endpoint_ref='device://'||device.id AND retired.provider_endpoint_id=device.id
`;

export const vmRecoveryTargetSql = `
  FROM (${retiredVmBindingsSql}) retired
  JOIN machines previous ON previous.id=retired.machine_id
  JOIN machines source ON source.host_os=previous.host_os AND source.architecture=previous.architecture
  JOIN host_enrollments device ON device.machine_id=source.id
    AND device.host_identity IS NOT NULL AND device.device_credential_hash IS NOT NULL
  JOIN runtime_identities runtime ON runtime.id=retired.runtime_identity_id
  JOIN installations i ON i.singleton=1
  WHERE source.id=? AND source.id<>retired.machine_id
    AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.enrollment_id=device.id)
    AND (retired.provider_endpoint_id=retired.enrollment_id OR retired.provider_endpoint_id=device.id
      OR EXISTS(SELECT 1 FROM host_retirements h
        WHERE h.enrollment_id=retired.provider_endpoint_id AND h.retired_at_ms IS NOT NULL))
    AND (retired.provider_endpoint_id=device.id OR EXISTS(SELECT 1 FROM allocations a
      WHERE a.machine_id=retired.machine_id AND a.runtime_identity_id=retired.runtime_identity_id
        AND a.desired_state='absent' AND a.cleanup_status<>'complete'))
`;

// A quarantined VM with a recorded native ID can prove that the new service
// sees its original owner, or can supply a complete inventory showing it absent.
export const vmRecoveryWitnessesSql = `
  ${vmWitnessSelectSql}
    AND a.desired_state='absent' AND a.cleanup_status<>'complete' AND item.provider_id IS NOT NULL
  ORDER BY a.id,item.id
`;
