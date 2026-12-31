import { retainedVmStageClaimSql } from "../checkout-storage-stage-capacity.js";
/** Each query selects one consistent proof snapshot for an exact owner, Ticket, Lease, and generation. */
export const TICKET_READY_INVENTORY_SQL = `SELECT
 t.id AS ticketId,t.consumer_id AS consumerId,t.phase AS ticketPhase,t.ready_at_ms AS readyAtMs,
 l.id AS leaseId,l.generation AS generation,l.state AS leaseState,l.expires_at_ms AS expiresAtMs,
 l.claimed_at_ms AS claimedAtMs,l.claim_by_ms AS claimByMs,
 a.id AS allocationId,a.generation AS allocationGeneration,a.control_version AS controlVersion,
 a.desired_state AS desiredState,a.observed_state AS observedState,a.cleanup_status AS allocationCleanup,
 a.manifest_complete AS manifestComplete,a.manifest_id AS manifestId,r.contract_hash AS contractHash,
 ia.requirements_json AS requirementsJson,ia.content_digest AS primaryDigest,
 json_extract(a.actual_resources_json,'$.executionMode') AS executionMode,
 json_patch(json_object('identity',json_extract(a.actual_resources_json,'$.receipt.identity'),
 'contractHash',json_extract(a.actual_resources_json,'$.receipt.contractHash'),
 'manifestId',json_extract(a.actual_resources_json,'$.receipt.manifestId'),
 'manifestHash',json_extract(a.actual_resources_json,'$.receipt.manifestHash'),
 'objectIds',json_extract(a.actual_resources_json,'$.receipt.objectIds')),
 json_object('startupTools',CASE WHEN json_type(t.request_json,'$.startupTools') IS NOT NULL
  THEN json_extract(a.actual_resources_json,'$.receipt.startupTools') END)) AS readyJson,
 (SELECT json_group_array(json_object('id',json_extract(j.value,'$.id'),'kind',json_extract(j.value,'$.kind'),
 'ownership',json_extract(j.value,'$.ownership'),'identity',json_extract(j.value,'$.identity'),
 'details',CASE WHEN json_extract(j.value,'$.details.memberName') IS NOT NULL THEN
 json_object('memberName',json_extract(j.value,'$.details.memberName'),
 'artifactDigest',json_extract(j.value,'$.details.artifactDigest'),'ipv4',json_extract(j.value,'$.details.ipv4'),
 'resources',json_extract(j.value,'$.details.resources'),'target',json_extract(j.value,'$.details.target'),'mountBindings',json_extract(j.value,'$.details.mountBindings')) ELSE NULL END,
 'contractHash',json_extract(j.value,'$.contractHash'))) FROM json_each(a.actual_resources_json,'$.objects') j) AS objectsJson,
 (SELECT json_group_array(json_object('id',COALESCE(m.provider_id,m.id),'kind',m.kind,'ownership',m.ownership,
 'state',m.observed_state,'identity',json(m.ownership_json))) FROM managed_resources m
 WHERE m.allocation_id=a.id AND m.generation=l.generation) AS managedJson,
 p.id AS provisionId,p.state AS provisionState,p.kind AS provisionKind,
 COALESCE(p.installation_id, (SELECT i.installation_id FROM installations i WHERE i.singleton=1 AND p.allocation_id=a.id)) AS provisionInstallationId,p.generation AS provisionGeneration,
 p.control_version AS provisionControlVersion,p.runtime_identity_id AS provisionRuntimeId,
 p.connection_revision_id AS provisionConnectionId,
 (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id) AS claimCount,
 (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'committed') AS uncommittedClaims,
 (SELECT count(*) FROM operations o WHERE o.allocation_id=a.id AND o.generation=l.generation
 AND (o.state='unknown' OR EXISTS(SELECT 1 FROM json_each(COALESCE(o.result_json,'{}'),'$.createEffects') e
 WHERE json_extract(e.value,'$.state')='unknown'))) AS unknownOperations
 FROM tickets t JOIN leases l ON l.ticket_id=t.id
 JOIN allocations a ON a.id=l.allocation_id AND a.ticket_id=t.id AND a.purpose='tenant'
 JOIN resolved_provision_contracts r ON r.id=a.resolved_provision_contract_id
 JOIN image_artifacts ia ON ia.id=a.image_artifact_id
 JOIN operations p ON p.id=json_extract(a.actual_resources_json,'$.receipt.identity.operationId') AND p.allocation_id=a.id
 WHERE t.id=? AND t.consumer_id=? AND l.id=? AND l.generation=? AND a.generation=l.generation
 AND a.runtime_identity_id=json_extract(a.actual_resources_json,'$.receipt.identity.runtimeIdentityId')
 AND json_extract(a.actual_resources_json,'$.receipt.startupTools') IS json_extract(p.result_json,'$.startupTools')
 AND NOT EXISTS(SELECT 1 FROM json_each(t.request_json,'$.startupTools') requested
  WHERE NOT EXISTS(SELECT 1 FROM json_each(a.actual_resources_json,'$.receipt.startupTools') tools
   WHERE json_extract(tools.value,'$.toolId')=json_extract(requested.value,'$.toolId')
     AND json_extract(tools.value,'$.version')=json_extract(requested.value,'$.version')))
 AND json_extract(a.actual_resources_json,'$.receipt.identity.installationId')=(SELECT installation_id FROM installations WHERE singleton=1)`;

export const TICKET_CLEANUP_PROOF_SQL = `SELECT
 t.id AS ticketId,t.consumer_id AS consumerId,t.phase AS ticketPhase,t.cleanup_status AS ticketCleanup,
 ia.requirements_json AS requirementsJson,ia.content_digest AS primaryDigest,
 json_extract(t.request_json,'$.access.protocol') AS accessProtocol,
 l.id AS leaseId,l.generation AS generation,l.state AS leaseState,l.revoked_at_ms AS revokedAtMs,
 a.id AS allocationId,a.generation AS allocationGeneration,a.control_version AS controlVersion,
 a.desired_state AS desiredState,a.observed_state AS observedState,a.cleanup_status AS allocationCleanup,
 a.manifest_complete AS manifestComplete,a.manifest_id AS manifestId,r.contract_hash AS contractHash,
 COALESCE(json_extract(r.network_binding_json,'$.enforcement'),'docker_iptables') AS networkEnforcement,
 json_extract(a.actual_resources_json,'$.executionMode') AS executionMode,
 json_object('identity',json_extract(a.actual_resources_json,'$.receipt.identity'),
   'contractHash',json_extract(a.actual_resources_json,'$.receipt.contractHash'),
   'manifestId',json_extract(a.actual_resources_json,'$.receipt.manifestId'),
   'manifestHash',json_extract(a.actual_resources_json,'$.receipt.manifestHash'),
   'objectIds',json_extract(a.actual_resources_json,'$.receipt.objectIds')) AS readyJson,
 (SELECT json_group_array(json_object('id',json_extract(j.value,'$.id'),'kind',json_extract(j.value,'$.kind'),
   'ownership',json_extract(j.value,'$.ownership'),'identity',json_extract(j.value,'$.identity'),
   'details',CASE WHEN json_extract(j.value,'$.details.memberName') IS NOT NULL THEN
 json_object('memberName',json_extract(j.value,'$.details.memberName'),
 'artifactDigest',json_extract(j.value,'$.details.artifactDigest'),'ipv4',json_extract(j.value,'$.details.ipv4'),
 'resources',json_extract(j.value,'$.details.resources'),'target',json_extract(j.value,'$.details.target'),'mountBindings',json_extract(j.value,'$.details.mountBindings')) ELSE NULL END,
 'contractHash',json_extract(j.value,'$.contractHash'),'evidence',json_extract(j.value,'$.evidence')))
   FROM json_each(a.actual_resources_json,'$.objects') j) AS objectsJson,
 (SELECT json_group_array(json_object('id',COALESCE(m.provider_id,m.id),'kind',m.kind,'ownership',m.ownership,
   'state',m.observed_state,'identity',json_remove(json(m.ownership_json),'$.referenceKey'))) FROM managed_resources m
   WHERE m.allocation_id=a.id AND m.generation=l.generation) AS managedJson,
 (SELECT json_group_array(json_object('id',o.id,'allocationId',o.allocation_id,'installationId',COALESCE(o.installation_id, (SELECT i.installation_id FROM installations i WHERE i.singleton=1 AND o.allocation_id=a.id)),
   'generation',o.generation,'controlVersion',o.control_version,'runtimeIdentityId',o.runtime_identity_id,
   'connectionRevisionId',o.connection_revision_id,'kind',o.kind,'state',o.state,
   'createdAtMs',o.created_at_ms,'updatedAtMs',o.updated_at_ms,
   'evidence',json_object('verifiedAbsentAtMs',json_extract(o.result_json,'$.verifiedAbsentAtMs'),
     'noExternalCreate',json_extract(o.result_json,'$.noExternalCreate'),
     'inventory',json_extract(o.result_json,'$.inventory'),'resources',json_extract(o.result_json,'$.resources'),
     'destructionReceipts',json((SELECT json_group_array(json_object('resourceId',json_extract(d.value,'$.resourceId'),
       'kind',json_extract(d.value,'$.kind'),'presence',json_extract(d.value,'$.presence'),
       'runtime',json_extract(d.value,'$.runtime'),'identity',json_extract(d.value,'$.identity'),
       'networkRules',json_extract(d.value,'$.networkRules'),'verifiedAtMs',json_extract(d.value,'$.verifiedAtMs')))
       FROM json_each(o.result_json,'$.destructionReceipts') d))))) FROM operations o
   WHERE o.allocation_id=a.id AND o.generation=l.generation AND o.control_version=a.control_version
     AND o.kind='allocation.cleanup') AS cleanupJson,
 (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id) AS claimCount,
 (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'released' AND NOT ${retainedVmStageClaimSql("c")}) AS unreleasedClaims,
 (SELECT count(*) FROM operations p WHERE p.allocation_id=a.id AND p.generation=l.generation
   AND (p.state IN ('pending','running','unknown') OR (p.state='failed' AND NOT (p.kind='lease.renew' AND COALESCE(json(p.result_json),'') IN ('{"code":"lease_or_authorization_changed"}','{"code":"decision_deadline_expired"}'))) OR EXISTS(SELECT 1
     FROM json_each(COALESCE(p.result_json,'{}'),'$.createEffects') e WHERE json_extract(e.value,'$.state')='unknown'))) AS unresolvedOperations
 FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id AND a.ticket_id=t.id AND a.purpose='tenant'
 JOIN resolved_provision_contracts r ON r.id=a.resolved_provision_contract_id
 JOIN image_artifacts ia ON ia.id=a.image_artifact_id
 WHERE t.id=? AND t.consumer_id=? AND l.id=? AND l.generation=? AND a.generation=l.generation
 AND a.runtime_identity_id=json_extract(a.actual_resources_json,'$.receipt.identity.runtimeIdentityId')
 AND json_extract(a.actual_resources_json,'$.receipt.identity.installationId')=(SELECT installation_id FROM installations WHERE singleton=1)`;

export const PRE_READY_CLEANUP_PROOF_SQL = `SELECT
 t.id AS ticketId,t.consumer_id AS consumerId,t.phase AS phase,t.cleanup_status AS ticketCleanup,
 t.ready_at_ms AS readyAt,l.id AS leaseId,l.generation AS generation,l.state AS leaseState,l.revoked_at_ms AS revokedAt,
 a.id AS allocationId,a.control_version AS controlVersion,a.runtime_identity_id AS runtimeIdentityId,
 a.desired_state AS desiredState,a.observed_state AS observedState,a.cleanup_status AS allocationCleanup,
 a.manifest_id AS manifestId,a.manifest_complete AS manifestComplete,
 a.resolved_provision_contract_id AS resolvedId,r.contract_hash AS contractHash,ia.requirements_json AS requirementsJson,
 COALESCE(json_extract(r.network_binding_json,'$.enforcement'),'docker_iptables') AS networkEnforcement,
 (SELECT installation_id FROM installations WHERE singleton=1) AS installationId,
 (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id) AS claimCount,
 (SELECT count(*) FROM capacity_claims c WHERE c.allocation_id=a.id AND c.state<>'released' AND NOT ${retainedVmStageClaimSql("c")}) AS unreleasedClaims,
 (SELECT count(*) FROM operations o WHERE o.allocation_id=a.id AND
   (o.generation<>l.generation OR o.state IN ('planned','running','unknown') OR
    (o.state='failed' AND NOT (o.kind='lease.renew' AND COALESCE(json(o.result_json),'') IN
      ('{"code":"lease_or_authorization_changed"}','{"code":"decision_deadline_expired"}'))) OR
    EXISTS(SELECT 1 FROM json_each(COALESCE(o.result_json,'{}'),'$.createEffects') e
      WHERE json_extract(e.value,'$.state')='unknown'))) AS unresolvedOperations,
 (SELECT json_group_array(json_object('identity',json_object(
   'installationId',COALESCE(p.installation_id,(SELECT i.installation_id FROM installations i WHERE i.singleton=1 AND p.allocation_id=a.id)),
   'allocationId',p.allocation_id,'generation',p.generation,'controlVersion',p.control_version,'operationId',p.id,
   'runtimeIdentityId',p.runtime_identity_id,'connectionRevisionId',p.connection_revision_id,'purpose',a.purpose),
   'state',p.state,'attemptCount',p.attempt_count,'createdAt',p.created_at_ms,'updatedAt',p.updated_at_ms,
   'executionMode',json_extract(p.intent_json,'$.executionMode'),'journalVersion',json_extract(p.result_json,'$.createJournalVersion'),
   'effects',json((SELECT json_group_array(json_object('key',e.key,'kind',json_extract(e.value,'$.kind'),
     'name',json_extract(e.value,'$.name'),'state',json_extract(e.value,'$.state'),
     'resourceId',json_extract(e.value,'$.resourceId'),'requestedAt',json_extract(e.value,'$.requestedAtMs'),
     'observedAt',json_extract(e.value,'$.observedAtMs'))) FROM json_each(COALESCE(p.result_json,'{}'),'$.createEffects') e))))
   FROM operations p WHERE p.allocation_id=a.id AND p.kind='allocation.provision') AS createsJson,
 (SELECT json_group_array(json_object('identity',json_object(
   'installationId',COALESCE(o.installation_id,(SELECT i.installation_id FROM installations i WHERE i.singleton=1 AND o.allocation_id=a.id)),
   'allocationId',o.allocation_id,'generation',o.generation,'controlVersion',o.control_version,'operationId',o.id,
   'runtimeIdentityId',o.runtime_identity_id,'connectionRevisionId',o.connection_revision_id,'purpose',a.purpose),
   'state',o.state,'createdAt',o.created_at_ms,'updatedAt',o.updated_at_ms,
   'verifiedAt',json_extract(o.result_json,'$.verifiedAbsentAtMs'),'noExternalCreate',json_extract(o.result_json,'$.noExternalCreate'),
   'inventory',json_extract(o.result_json,'$.inventory'),'resources',json_extract(o.result_json,'$.resources'),
   'receipts',json((SELECT json_group_array(json_object('resourceId',json_extract(d.value,'$.resourceId'),
     'kind',json_extract(d.value,'$.kind'),'presence',json_extract(d.value,'$.presence'),
     'runtime',json_extract(d.value,'$.runtime'),'identity',json_extract(d.value,'$.identity'),
     'networkRules',json_extract(d.value,'$.networkRules'),'verifiedAtMs',json_extract(d.value,'$.verifiedAtMs')))
     FROM json_each(o.result_json,'$.destructionReceipts') d))))
   FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.cleanup' AND o.control_version=a.control_version) AS cleanupJson,
 (SELECT json_group_array(json_object('id',COALESCE(m.provider_id,m.id),'kind',m.kind,'ownership',m.ownership,
   'state',m.observed_state,'identity',json_remove(json(m.ownership_json),'$.referenceKey'),
   'memberName',json_extract(m.details_json,'$.memberName'),'nativeName',json_extract(m.details_json,'$.nativeName'),
   'checkoutSlotId',json_extract(m.details_json,'$.checkoutSlotId'),
   'contractHash',json_extract(m.details_json,'$.contractHash')))
   FROM managed_resources m WHERE m.allocation_id=a.id) AS managedJson
 FROM tickets t JOIN leases l ON l.ticket_id=t.id
 JOIN allocations a ON a.id=l.allocation_id AND a.ticket_id=t.id AND a.generation=l.generation AND a.purpose='tenant'
 JOIN image_artifacts ia ON ia.id=a.image_artifact_id
 LEFT JOIN resolved_provision_contracts r ON r.id=a.resolved_provision_contract_id AND r.node_id=a.node_id
 WHERE t.id=? AND t.consumer_id=? AND l.id=? AND l.generation=?
 AND t.ready_at_ms IS NULL AND json_type(a.actual_resources_json,'$.receipt') IS NULL`;
