import { recoveredVmBindingsSql } from "./recovered-vm.js";

// A fresh enrollment can prove control of the same native Engine through a
// verified connection revision. The original operation and owning node stay
// archived, and only cleanup may consume this replacement transport.
export const deviceDockerReplacementBindingsSql = `
  SELECT retired.machine_id, previous.runtime_identity_id, revision.id AS revision_id,
         active.id AS enrollment_id
  FROM host_retirements retired
  JOIN nodes previous ON previous.machine_id=retired.machine_id AND previous.backend_kind='docker'
  JOIN provider_connections archived ON archived.id=previous.provider_connection_id
    AND archived.runtime_identity_id=previous.runtime_identity_id
  JOIN provider_connection_revisions frozen ON frozen.id=archived.current_revision_id
    AND frozen.connection_id=archived.id AND frozen.verified_runtime_identity_id=previous.runtime_identity_id
    AND frozen.provider_endpoint_id=retired.enrollment_id
    AND frozen.endpoint_ref='device://'||retired.enrollment_id
    AND json_extract(frozen.config_json,'$.transport')='device'
  JOIN provider_connections current ON current.runtime_identity_id=previous.runtime_identity_id
    AND current.backend_kind='docker' AND current.enabled=1
  JOIN provider_connection_revisions revision ON revision.id=current.current_revision_id
    AND revision.connection_id=current.id AND revision.verified_runtime_identity_id=previous.runtime_identity_id
    AND json_extract(revision.config_json,'$.transport')='device'
    AND json_extract(revision.evidence_json,'$.transport')='device'
  JOIN host_enrollments active ON active.id=revision.provider_endpoint_id
    AND revision.endpoint_ref='device://'||active.id
    AND active.host_identity IS NOT NULL AND active.device_credential_hash IS NOT NULL
    AND active.machine_id<>retired.machine_id
  WHERE retired.mode='force' AND retired.retired_at_ms IS NOT NULL
    AND revision.verified_at_ms>=retired.retired_at_ms
`;

// A guest's Engine keeps its pinned SSH revision when the exact Hyper-V host
// returns. The enclosing VM, its native ID, and the child pool own this binding.
const recoveredHyperVGuestBindingsSql = `
  SELECT host.machine_id,docker.runtime_identity_id,revision.id AS revision_id
  FROM (${recoveredVmBindingsSql}) host
  JOIN allocations guest ON guest.machine_id=host.machine_id AND guest.runtime_identity_id=host.runtime_identity_id
  JOIN nodes parent ON parent.id=guest.node_id AND parent.machine_id=host.machine_id
    AND parent.runtime_identity_id=host.runtime_identity_id AND parent.backend_kind='hyperv'
  JOIN hyperv_ubuntu_bases base ON base.allocation_id=guest.id
  JOIN nodes docker ON docker.id=base.docker_node_id AND docker.machine_id=guest.machine_id AND docker.backend_kind='docker'
  JOIN capacity_pools pool ON pool.id=docker.pool_id AND pool.machine_id=guest.machine_id AND pool.parent_allocation_id=guest.id
  JOIN runtime_identities engine ON engine.id=docker.runtime_identity_id
    AND engine.backend_kind='docker' AND engine.native_kind='docker_engine'
  JOIN provider_connections connection ON connection.id=docker.provider_connection_id
    AND connection.backend_kind='docker' AND connection.runtime_identity_id=engine.id
  JOIN provider_connection_revisions revision ON revision.id=connection.current_revision_id
    AND revision.connection_id=connection.id AND revision.verified_runtime_identity_id=engine.id
    AND revision.provider_endpoint_id=guest.id AND revision.endpoint_ref LIKE 'ssh://%'
    AND revision.secret_version_ref IS NOT NULL AND json_extract(revision.config_json,'$.transport')='ssh'
    AND json_extract(revision.config_json,'$.scope')='hyperv-guest'
    AND json_extract(revision.config_json,'$.guestGeneration')=guest.generation
  JOIN operations provision ON provision.allocation_id=guest.id AND provision.generation=guest.generation
    AND provision.runtime_identity_id=host.runtime_identity_id
    AND provision.kind='allocation.provision' AND provision.state='succeeded'
    AND json_extract(provision.result_json,'$.infrastructure.vmId')=json_extract(revision.config_json,'$.guestVmId')
    AND json_extract(provision.result_json,'$.infrastructure.engineId')=engine.native_id
  WHERE host.execution_mode='hyperv' AND guest.desired_state='absent'
    AND guest.cleanup_status<>'complete'
`;

/** An archived guest allocation cannot retain a live lease or renewal. */
export function retiredGuestAccessRevokedSql(allocation: string): string {
  return `NOT EXISTS(
    SELECT 1 FROM leases l WHERE l.allocation_id=${allocation}
      AND (l.state<>'revoked' OR EXISTS(
        SELECT 1 FROM lease_renewals pending WHERE pending.lease_id=l.id AND pending.state='pending'))
  )`;
}

/** Checks that the recorded parent is still the exact owner of the child pool. */
export const retiredGuestParentProofSql = `
  EXISTS(
    SELECT 1 FROM nodes child
    JOIN capacity_pools p ON p.id=child.pool_id
    JOIN allocations parent ON parent.id=p.parent_allocation_id AND parent.machine_id=child.machine_id
    JOIN hyperv_ubuntu_bases base ON base.allocation_id=parent.id AND base.docker_node_id=child.id
    JOIN host_retirements retired ON retired.machine_id=parent.machine_id AND retired.mode='force'
      AND retired.retired_at_ms IS NOT NULL
    JOIN operations provision ON provision.allocation_id=parent.id AND provision.generation=parent.generation
      AND provision.kind='allocation.provision' AND provision.state='succeeded'
    CROSS JOIN (SELECT ? AS receipt) proof
    WHERE child.id=allocations.node_id AND child.backend_kind='docker' AND parent.desired_state='absent'
      AND parent.id=json_extract(proof.receipt,'$.parentVm.identity.allocationId')
      AND parent.generation=json_extract(proof.receipt,'$.parentVm.identity.generation')
      AND parent.runtime_identity_id=json_extract(proof.receipt,'$.parentVm.identity.runtimeIdentityId')
      AND provision.id=json_extract(proof.receipt,'$.parentVm.identity.operationId')
      AND provision.connection_revision_id=json_extract(proof.receipt,'$.parentVm.identity.connectionRevisionId')
      AND json_extract(provision.result_json,'$.infrastructure.vmId')=json_extract(proof.receipt,'$.parentVm.nativeVmId')
  )`;
export const recoveredDockerBindingsSql = `
  SELECT retired.machine_id, retired.runtime_identity_id, retired.revision_id
  FROM (${deviceDockerReplacementBindingsSql}) retired
  UNION ALL
  SELECT retired.machine_id, node.runtime_identity_id, revision.id AS revision_id
  FROM host_retirements retired
  JOIN host_enrollments active ON active.host_identity=retired.host_identity
  JOIN nodes node ON node.machine_id=active.machine_id AND node.backend_kind='docker'
  JOIN provider_connections connection ON connection.id=node.provider_connection_id
    AND connection.enabled=1 AND connection.runtime_identity_id=node.runtime_identity_id
  JOIN provider_connection_revisions revision ON revision.id=connection.current_revision_id
    AND revision.connection_id=connection.id AND revision.provider_endpoint_id=active.id
    AND revision.verified_runtime_identity_id=node.runtime_identity_id
    AND json_extract(revision.config_json,'$.transport')='ssh'
  WHERE retired.mode='force' AND retired.retired_at_ms IS NOT NULL
    AND active.machine_id<>retired.machine_id
  UNION ALL
  SELECT retired.machine_id,node.runtime_identity_id,revision.id AS revision_id
  FROM host_retirements retired
  JOIN host_enrollments device ON device.id=retired.enrollment_id AND device.machine_id=retired.machine_id
    AND device.device_credential_hash IS NOT NULL
    AND device.device_last_seen_at_ms>retired.retired_at_ms
  JOIN nodes node ON node.machine_id=device.machine_id AND node.backend_kind='docker'
  JOIN provider_connections connection ON connection.id=node.provider_connection_id
    AND connection.runtime_identity_id=node.runtime_identity_id
  JOIN provider_connection_revisions revision ON revision.id=connection.current_revision_id
    AND revision.connection_id=connection.id AND revision.provider_endpoint_id=device.id
    AND revision.verified_runtime_identity_id=node.runtime_identity_id
    AND revision.endpoint_ref='device://'||device.id
    AND json_extract(revision.config_json,'$.transport')='device'
  WHERE retired.mode='force' AND retired.retired_at_ms IS NOT NULL
    AND NOT EXISTS(
      SELECT 1 FROM (${deviceDockerReplacementBindingsSql}) replacement
      WHERE replacement.machine_id=retired.machine_id
        AND replacement.runtime_identity_id=node.runtime_identity_id
    )
  UNION ALL
  ${recoveredHyperVGuestBindingsSql}
`;
