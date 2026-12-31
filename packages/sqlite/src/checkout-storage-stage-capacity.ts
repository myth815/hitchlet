import { createHash } from "node:crypto";
import { VmNativeArchiveStageSelectionSchema } from "@hitchlet/contracts/internal";
import type { ProvisionIdentity } from "@hitchlet/execution-contract";
import type { Statement } from "./protocol.js";

/** Capacity is physical, not a second consumer-retained-version charge. */
export function vmStageCapacityClaimId(
  identity: Pick<ProvisionIdentity, "allocationId" | "generation">,
): string {
  const b = createHash("sha256")
    .update(
      JSON.stringify([
        "checkout-vm-stage-capacity",
        identity.allocationId,
        identity.generation,
      ]),
    )
    .digest()
    .subarray(0, 16);
  b[6] = (b[6]! & 15) | 64;
  b[8] = (b[8]! & 63) | 128;
  const h = b.toString("hex");
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    h.slice(12, 16),
    h.slice(16, 20),
    h.slice(20),
  ].join("-");
}
/** Each member is a new physical file in this replica's exact allocation-private directory. */
export function vmStageDeclaredBytes(
  request: Readonly<Record<string, unknown>> | undefined,
): number {
  const selection = VmNativeArchiveStageSelectionSchema.parse(
    request?.selection,
  );
  const bytes = selection.members.reduce((sum, m) => {
    const next = sum + m.sizeBytes;
    if (!Number.isSafeInteger(next))
      throw Error("checkout_staging_capacity_invalid");
    return next;
  }, 0);
  return bytes;
}
const mib = 1048576;
// Use durable intents as the source of the aggregate. Replays do not add a second
// charge; settled stages use the actual verified target physical size and retained physical
// dependencies continue consuming the same pool until native absence is recorded.
const aggregate = `WITH stage AS (
 SELECT COUNT(*) active, COALESCE(SUM(CASE WHEN s.receipt_json IS NOT NULL THEN CAST(json_extract(s.receipt_json,'$.chargedBytes') AS INTEGER)
 ELSE (SELECT COALESCE(SUM(CAST(json_extract(m.value,'$.sizeBytes') AS INTEGER)),0) FROM json_each(s.prepared_json,'$.replica.nativeRequest.selection.members') m) END),0) bytes
 FROM checkout_storage_staged_replicas s WHERE s.allocation_id=? AND s.generation=?
 AND json_extract(s.prepared_json,'$.replica.backendKind') IN ('hyperv','tart')
 AND (s.cleanup_json IS NULL OR json_extract(s.cleanup_json,'$.kind')='retained')
 ), amount AS (SELECT active, CAST(bytes/${mib} AS INTEGER)+(bytes%${mib}>0) scratch FROM stage)`;
function bump(id: string, now: number): Statement {
  return {
    kind: "run",
    sql: "UPDATE capacity_pools SET version=version+1,updated_at_ms=? WHERE id=(SELECT pool_id FROM capacity_claims WHERE id=?)",
    params: [now, id],
    expectChanges: 1,
  };
}
/** Run after inserting the exact stage intent, before sending any bytes, in one write transaction. */
export function reserveVmStageCapacity(
  identity: ProvisionIdentity,
  now: number,
): readonly Statement[] {
  const id = vmStageCapacityClaimId(identity);
  return [
    {
      kind: "run",
      sql:
        aggregate +
        ` INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,version,created_at_ms,updated_at_ms)
    SELECT ?,a.id,p.id,'storage','committed',0,0,amount.scratch,1,?,? FROM amount
    JOIN allocations a ON a.id=? AND a.generation=? AND a.runtime_identity_id=? AND a.control_version=? AND a.desired_state='present' AND a.purpose='tenant'
    JOIN operations o ON o.id=? AND o.allocation_id=a.id AND o.generation=a.generation AND o.control_version=a.control_version AND o.runtime_identity_id=a.runtime_identity_id
      AND o.kind='allocation.provision' AND o.installation_id IS NULL AND o.state='running' AND o.owner_token IS NOT NULL AND o.locked_until_ms>=? AND o.connection_revision_id=?
    JOIN installations j ON j.singleton=1 AND j.installation_id=? AND j.controller_epoch=o.controller_epoch
    JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
    JOIN capacity_claims base ON base.allocation_id=a.id AND base.pool_id=n.pool_id AND base.component='combined' AND base.state IN ('reserved','committed')
    JOIN capacity_pools p ON p.id=base.pool_id
    WHERE amount.active>0 AND amount.scratch>=0 AND (SELECT COALESCE(SUM(c.scratch_mib),0) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state<>'released' AND c.id<>?)+amount.scratch<=p.total_scratch_mib-p.system_scratch_mib
    ON CONFLICT(id) DO UPDATE SET scratch_mib=excluded.scratch_mib,state='committed',version=capacity_claims.version+1,updated_at_ms=excluded.updated_at_ms
    WHERE capacity_claims.allocation_id=excluded.allocation_id AND capacity_claims.pool_id=excluded.pool_id AND capacity_claims.component='storage' AND capacity_claims.state IN ('committed','quarantined')`,
      params: [
        identity.allocationId,
        identity.generation,
        id,
        now,
        now,
        identity.allocationId,
        identity.generation,
        identity.runtimeIdentityId,
        identity.controlVersion,
        identity.operationId,
        now,
        identity.connectionRevisionId,
        identity.installationId,
        id,
      ],
      expectChanges: 1,
    },
    bump(id, now),
  ];
}
/** Receiver logical bytes were verified against the manifest; filesystem allocation
 * is independently measured at the target and may be larger. Record that physical
 * occupancy even when it cannot fit the remaining pool. A quarantined claim continues
 * counting every byte but is not admissible for READY until headroom is recovered. */
export function settleVmStageReceiptCapacity(
  identity: ProvisionIdentity,
  now: number,
): readonly Statement[] {
  const id = vmStageCapacityClaimId(identity);
  return [
    {
      kind: "run",
      sql:
        aggregate +
        ` UPDATE capacity_claims SET scratch_mib=(SELECT scratch FROM amount),
    state=CASE WHEN EXISTS(SELECT 1 FROM capacity_pools p WHERE p.id=capacity_claims.pool_id
      AND (SELECT COALESCE(SUM(c.scratch_mib),0) FROM capacity_claims c WHERE c.pool_id=p.id AND c.state<>'released' AND c.id<>capacity_claims.id)+(SELECT scratch FROM amount)<=p.total_scratch_mib-p.system_scratch_mib)
    THEN 'committed' ELSE 'quarantined' END,
    version=version+1,updated_at_ms=? WHERE id=? AND allocation_id=? AND component='storage' AND state IN ('committed','quarantined')
    AND (SELECT active FROM amount)>0`,
      params: [
        identity.allocationId,
        identity.generation,
        now,
        id,
        identity.allocationId,
      ],
      expectChanges: 1,
    },
    bump(id, now),
  ];
}
/** Run only with actual native absence (including a retained dependency's reclaim). */
export function vmStageCapacityStatements(
  identity: Pick<ProvisionIdentity, "allocationId" | "generation">,
  now: number,
  evidenceId?: string,
): readonly Statement[] {
  const id = vmStageCapacityClaimId(identity);
  return [
    {
      kind: "run",
      sql:
        aggregate +
        ` UPDATE capacity_claims SET scratch_mib=(SELECT scratch FROM amount),
    state=CASE WHEN (SELECT active FROM amount)=0 THEN 'released' ELSE state END,
    released_at_ms=CASE WHEN (SELECT active FROM amount)=0 THEN ? ELSE NULL END,
    release_evidence_ref=CASE WHEN (SELECT active FROM amount)=0 THEN ? ELSE release_evidence_ref END,
    version=version+1,updated_at_ms=? WHERE id=? AND allocation_id=? AND component='storage' AND state IN ('committed','quarantined')
    AND (SELECT scratch FROM amount)<=scratch_mib AND ((SELECT active FROM amount)>0 OR ? IS NOT NULL)`,
      params: [
        identity.allocationId,
        identity.generation,
        now,
        evidenceId ?? null,
        now,
        id,
        identity.allocationId,
        evidenceId ?? null,
      ],
      expectChanges: 1,
    },
    bump(id, now),
  ];
}

/** A retained parent is Storage physical occupancy, not an active Ticket claim. */
export function retainedVmStageClaimSql(c: string): string {
  return `(${c}.component='storage' AND EXISTS(SELECT 1 FROM checkout_storage_staged_replicas stage
    WHERE stage.allocation_id=${c}.allocation_id AND json_extract(stage.cleanup_json,'$.kind')='retained'
    AND json_extract(stage.cleanup_json,'$.capacityClaimId')=${c}.id))`;
}
