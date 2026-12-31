import type { ClaimedOperation } from "@hitchlet/execution-contract";
import type { Storage } from "@hitchlet/sqlite";

/** A pending staged receiver belongs to the original allocation, not to an ordinary VM cleanup. */
export async function hasPendingVmStageCleanup(
  db: Pick<Storage, "get">,
  installationId: string,
  op: ClaimedOperation,
): Promise<boolean> {
  if (
    op.kind !== "allocation.cleanup" ||
    op.purpose !== "tenant" ||
    !op.ownerToken ||
    (op.intent.executionMode !== "hyperv" && op.intent.executionMode !== "tart")
  )
    return false;
  const entry = await db.get<{ pending: number }>(
    `SELECT 1 AS pending FROM checkout_storage_staged_replicas s
      JOIN allocations a ON a.id=s.allocation_id AND a.generation=s.generation
      JOIN operations original ON original.id=s.provision_operation_id AND original.allocation_id=a.id
        AND original.generation=a.generation AND original.kind='allocation.provision'
        AND original.installation_id IS NULL AND original.runtime_identity_id=a.runtime_identity_id
      JOIN operations current ON current.id=? AND current.allocation_id=a.id
        AND current.generation=a.generation AND current.installation_id IS NULL
        AND current.runtime_identity_id=a.runtime_identity_id AND current.connection_revision_id=original.connection_revision_id
      JOIN installations j ON j.singleton=1 AND j.installation_id=? AND j.controller_epoch=current.controller_epoch
        AND j.installation_id=json_extract(s.prepared_json,'$.identity.installationId')
        AND a.runtime_identity_id=json_extract(s.prepared_json,'$.identity.runtimeIdentityId')
        AND original.id=json_extract(s.prepared_json,'$.identity.operationId')
        AND original.connection_revision_id=json_extract(s.prepared_json,'$.identity.connectionRevisionId')
        AND original.control_version=json_extract(s.prepared_json,'$.identity.controlVersion')
      WHERE s.allocation_id=? AND s.generation=? AND s.cleanup_json IS NULL
        AND a.purpose='tenant' AND a.desired_state='absent' AND a.control_version=?
        AND current.kind='allocation.cleanup' AND current.state='running'
        AND current.owner_token=? AND current.control_version=a.control_version
        AND current.version=?
      LIMIT 1`,
    [
      op.id,
      installationId,
      op.allocationId,
      op.generation,
      op.controlVersion,
      op.ownerToken,
      op.version,
    ],
  );
  return entry !== undefined;
}
