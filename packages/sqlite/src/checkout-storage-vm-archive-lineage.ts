import {
  RegistryClosureProofSchema,
  RegistryObjectRefSchema,
  type RegistryClosureProof,
  type RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import {
  CheckoutStorageError,
  type StoredDiskVersion,
  type StorageReleaseAuthority,
} from "@hitchlet/resources/checkout-storage";
import type { Storage } from "./index.js";
const json = (v: unknown) =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
const fail = () =>
  new CheckoutStorageError("conflict", "native_vm_archive_lineage_unconfirmed");
export type VmArchiveLineageKey = {
  ownerId: string;
  operationId: string;
  versionId: string;
  targetReplicaId: string;
  targetRef: string;
};
export type PreparedVmArchiveLineage = VmArchiveLineageKey & {
  backendKind: "hyperv" | "tart";
  sourceReplicaId: string;
  sourceEvidenceId: string;
  locationRef: string;
  authority: StorageReleaseAuthority;
  slot: { kind: "system" } | { kind: "workspace"; slotId: string };
  parentVersionIds: readonly string[];
  originalDigests: readonly string[];
  root: RegistryObjectRef;
  objects: readonly RegistryObjectRef[];
};
type Row = { prepared_json: string; verified_json: string | null };
const args = (k: VmArchiveLineageKey) => [
  k.ownerId,
  k.operationId,
  k.versionId,
  k.targetReplicaId,
  k.targetRef,
];
async function row(db: Storage, key: VmArchiveLineageKey) {
  return db.get<Row>(
    "SELECT prepared_json,verified_json FROM checkout_storage_vm_archive_lineages WHERE owner_id=? AND operation_id=? AND version_id=? AND replica_id=? AND target_ref=?",
    args(key),
  );
}
function sameObjects(
  a: readonly RegistryObjectRef[],
  b: readonly RegistryObjectRef[],
) {
  return (
    a.length === b.length && a.every((o) => b.some((x) => json(x) === json(o)))
  );
}
export async function readPreparedVmArchiveLineage(
  db: Storage,
  key: VmArchiveLineageKey,
): Promise<PreparedVmArchiveLineage | undefined> {
  const current = await row(db, key);
  return current ? JSON.parse(current.prepared_json) : undefined;
}
/** Only the original authenticated protected saved replica can authorize a different physical package for its existing logical version. */
export async function prepareVmArchiveLineage(
  db: Storage,
  p: PreparedVmArchiveLineage,
): Promise<void> {
  const existing = await row(db, p);
  if (existing) {
    if (existing.prepared_json !== json(p)) throw fail();
    return;
  }
  if (
    p.root.source !== "delta" ||
    !p.objects.length ||
    p.objects.some((x) => x.source !== "delta") ||
    !p.objects.some((x) => json(x) === json(p.root)) ||
    new Set(p.objects.map((x) => x.source + "/" + x.digest)).size !==
      p.objects.length ||
    p.authority.backendKind !== p.backendKind
  )
    throw fail();
  RegistryObjectRefSchema.parse(p.root);
  p.objects.forEach((o) => RegistryObjectRefSchema.parse(o));
  const source = await db.get<{
    evidence_json: string;
    view_json: string;
    digests_json: string;
    plan_json: string;
    receipt_json: string;
    stop_point_id: string;
  }>(
    `SELECT r.evidence_json,v.view_json,v.digests_json,s.plan_json,s.receipt_json,c.stop_point_id
   FROM checkout_storage_replicas r JOIN checkout_storage_versions v ON v.owner_id=r.owner_id AND v.id=r.version_id
   JOIN checkout_storage_operations a ON a.owner_id=r.owner_id AND a.id=? AND a.kind='archive' AND a.plan_json IS NULL AND a.state<>'completed'
   JOIN checkout_storage_pins pin ON pin.owner_id=r.owner_id AND pin.pin_id=a.id AND pin.version_id=v.id
   JOIN checkout_storage_operations s ON s.owner_id=r.owner_id AND s.id=? AND s.kind='save' AND s.state='completed'
   JOIN checkout_storage_return_confirmations c ON c.owner_id=s.owner_id AND c.save_operation_id=s.id AND c.released_at_ms IS NOT NULL
   WHERE r.owner_id=? AND r.id=? AND r.version_id=? AND r.kind='local' AND r.location_ref=?
   AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions e WHERE e.owner_id=r.owner_id AND e.replica_id=r.id)
   AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas e WHERE e.owner_id=r.owner_id AND e.replica_id=r.id)`,
    [
      p.operationId,
      p.authority.saveFence.operationId,
      p.ownerId,
      p.sourceReplicaId,
      p.versionId,
      p.locationRef,
    ],
  );
  if (!source) throw fail();
  const evidence = JSON.parse(source.evidence_json),
    view = JSON.parse(source.view_json),
    plan = JSON.parse(source.plan_json),
    receipt = JSON.parse(source.receipt_json);
  const target = plan.targets?.find(
    (t: { replicaId: string }) => t.replicaId === p.sourceReplicaId,
  );
  if (
    evidence.replicaId !== p.sourceReplicaId ||
    evidence.evidenceId !== p.sourceEvidenceId ||
    evidence.locationRef !== p.locationRef ||
    json(evidence.releaseAuthority) !== json(p.authority) ||
    json(plan.fence) !== json(p.authority.saveFence) ||
    view.kind !== p.slot.kind ||
    (view.kind === "workspace" &&
      (p.slot.kind !== "workspace" || view.slotId !== p.slot.slotId)) ||
    json(view.parentVersionIds) !== json(p.parentVersionIds) ||
    json(JSON.parse(source.digests_json)) !== json(p.originalDigests) ||
    !target ||
    json(target.slot) !== json(p.slot) ||
    target.parentVersionId !== p.parentVersionIds[0] ||
    receipt.stopPointId !== source.stop_point_id ||
    (p.slot.kind === "system"
      ? receipt.system?.versionId !== p.versionId
      : !receipt.workspaces?.some(
          (w: { slotId: string; versionId: string }) =>
            w.slotId === (p.slot as { slotId: string }).slotId &&
            w.versionId === p.versionId,
        ))
  )
    throw fail();
  await db.run(
    "INSERT INTO checkout_storage_vm_archive_lineages(owner_id,operation_id,version_id,replica_id,target_ref,source_replica_id,prepared_json) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    [...args(p), p.sourceReplicaId, json(p)],
  );
  if ((await row(db, p))?.prepared_json !== json(p)) throw fail();
}
/** The independently verified receiver root must match every originally planned object. */
export async function verifyVmArchiveLineage(
  db: Storage,
  key: VmArchiveLineageKey,
  proof: RegistryClosureProof,
): Promise<void> {
  const current = await row(db, key),
    checked = RegistryClosureProofSchema.parse(proof);
  if (!current) throw fail();
  const p = JSON.parse(current.prepared_json) as PreparedVmArchiveLineage;
  if (
    checked.operationId !== key.operationId ||
    checked.replicaId !== key.targetReplicaId ||
    json(checked.root) !== json(p.root) ||
    !sameObjects(checked.objects, p.objects)
  )
    throw fail();
  if (current.verified_json) {
    const previous = RegistryClosureProofSchema.parse(
      JSON.parse(current.verified_json),
    );
    if (
      json(previous.root) !== json(checked.root) ||
      !sameObjects(previous.objects, checked.objects)
    )
      throw fail();
    return;
  }
  const result = await db.run(
    "UPDATE checkout_storage_vm_archive_lineages SET verified_json=? WHERE owner_id=? AND operation_id=? AND version_id=? AND replica_id=? AND target_ref=? AND prepared_json=? AND verified_json IS NULL",
    [json(checked), ...args(key), current.prepared_json],
  );
  if (result.changes !== 1n) {
    const later = await row(db, key);
    if (!later?.verified_json) throw fail();
    const previous = RegistryClosureProofSchema.parse(
      JSON.parse(later.verified_json),
    );
    if (
      json(previous.root) !== json(checked.root) ||
      !sameObjects(previous.objects, checked.objects)
    )
      throw fail();
  }
}
export async function vmArchiveLineageMatches(
  db: Storage,
  key: VmArchiveLineageKey,
  version: StoredDiskVersion,
  root: RegistryObjectRef | undefined,
  objects: readonly RegistryObjectRef[] | undefined,
  final: boolean,
): Promise<boolean> {
  const current = await row(db, key);
  if (!current) return false;
  const p = JSON.parse(current.prepared_json) as PreparedVmArchiveLineage;
  if (
    json(version.view.parentVersionIds) !== json(p.parentVersionIds) ||
    json(version.digests) !== json(p.originalDigests) ||
    (root && json(p.root) !== json(root)) ||
    (objects && !sameObjects(objects, p.objects))
  )
    throw fail();
  if (final) {
    if (!current.verified_json) throw fail();
    const verified = RegistryClosureProofSchema.parse(
      JSON.parse(current.verified_json),
    );
    if (
      json(verified.root) !== json(p.root) ||
      !sameObjects(verified.objects, p.objects)
    )
      throw fail();
  }
  return true;
}
