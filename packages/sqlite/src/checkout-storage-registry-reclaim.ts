import { randomUUID } from "node:crypto";
import {
  RegistryClosureProofSchema,
  type RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { Storage } from "./index.js";

const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
const fail = () =>
  new CheckoutStorageError("conflict", "registry_reclaim_authority_mismatch");
export type RegistryReclaimGrant = {
  ownerId: string;
  versionId: string;
  replicaId: string;
  claimId: string;
  grantId: string;
  targetRef: string;
  root: RegistryObjectRef;
  physicalId: string;
};
type Reference =
  | { kind: "replica"; ownerId: string; replicaId: string }
  | { kind: "catalog"; artifactId: string; artifactRef: string; digest: string }
  | {
      kind: "lineage";
      ownerId: string;
      operationId: string;
      replicaId: string;
    };
export type RegistryReclaimProof =
  | { kind: "absent"; grant: RegistryReclaimGrant; evidenceId: string }
  | {
      kind: "detached";
      grant: RegistryReclaimGrant;
      evidenceId: string;
      retained: Reference;
    };
export interface RegistryReclaimPort {
  /** Canonical physical endpoint+repository (credential identity never determines equality). */
  resolve(
    targetRef: string,
    source: RegistryObjectRef["source"],
  ): Promise<{ identity: string }>;
  resolveCatalog(artifactRef: string): Promise<string | undefined>;
  /** Receiver MUST serialize destructive effects against publication/restore, or return pending. */
  reconcile(
    grant: RegistryReclaimGrant,
    revalidate: () => Promise<boolean>,
  ): Promise<
    | { kind: "absent"; grant: RegistryReclaimGrant; evidenceId: string }
    | { kind: "pending" | "unsupported" }
  >;
}
type Replica = {
  owner_id: string;
  version_id: string;
  id: string;
  location_ref: string;
  evidence_json: string;
};
type Stored = { grant_json: string; proof_json: string | null };
type Scope = {
  ownerId: string;
  versionId: string;
  replicaId: string;
  claimId: string;
  targetRef: string;
};
type Decision =
  | { kind: "shared"; reference: Reference }
  | { kind: "unshared" }
  | { kind: "pending" };
async function find(db: Storage, ownerId: string, replicaId: string) {
  return db.get<Stored>(
    "SELECT grant_json,proof_json FROM checkout_storage_registry_reclaim_grants WHERE owner_id=? AND replica_id=?",
    [ownerId, replicaId],
  );
}
async function original(db: Storage, scope: Scope) {
  return db.get<Replica>(
    `SELECT r.* FROM checkout_storage_replicas r JOIN checkout_storage_reclaim_claims c ON c.owner_id=r.owner_id AND c.version_id=r.version_id AND c.id=? AND c.receipt_json IS NULL
 WHERE r.owner_id=? AND r.version_id=? AND r.id=? AND r.kind='registry' AND r.location_ref=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)`,
    [
      scope.claimId,
      scope.ownerId,
      scope.versionId,
      scope.replicaId,
      scope.targetRef,
    ],
  );
}
async function decision(
  db: Storage,
  grant: RegistryReclaimGrant,
  port: RegistryReclaimPort,
): Promise<Decision> {
  const resolver = new Map<string, Promise<{ identity: string }>>();
  const physical = (target: string, source: RegistryObjectRef["source"]) => {
    const key = JSON.stringify([target, source]);
    let p = resolver.get(key);
    if (!p) {
      p = port.resolve(target, source);
      resolver.set(key, p);
    }
    return p;
  };
  if (
    (await physical(grant.targetRef, grant.root.source)).identity !==
    grant.physicalId
  )
    return { kind: "pending" };
  let unresolved = false;
  const matching = async (
    target: string,
    objects: readonly RegistryObjectRef[],
  ) => {
    for (const o of objects) {
      if (o.digest !== grant.root.digest) continue;
      if (o.sizeBytes !== grant.root.sizeBytes) {
        unresolved = true;
        continue;
      }
      try {
        if ((await physical(target, o.source)).identity === grant.physicalId)
          return true;
      } catch {
        unresolved = true;
      }
    }
    return false;
  };
  const replicas = await db.all<Replica>(
    `SELECT r.* FROM checkout_storage_replicas r
    WHERE r.kind='registry' AND NOT (r.owner_id=? AND r.id=?) AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id AND g.proof_json IS NOT NULL)
      AND EXISTS(SELECT 1 FROM json_each(r.evidence_json,'$.objects') o WHERE json_extract(o.value,'$.digest')=?)`,
    [grant.ownerId, grant.replicaId, grant.root.digest],
  );
  for (const r of replicas) {
    const proof = RegistryClosureProofSchema.parse(JSON.parse(r.evidence_json));
    if (await matching(r.location_ref, proof.objects))
      return {
        kind: "shared",
        reference: { kind: "replica", ownerId: r.owner_id, replicaId: r.id },
      };
  }
  const catalog = await db.all<{ id: string; artifact_ref: string }>(
    `SELECT id,artifact_ref FROM image_artifacts WHERE content_digest=?`,
    [grant.root.digest],
  );
  for (const a of catalog) {
    try {
      const p = await port.resolveCatalog(a.artifact_ref);
      if (p === grant.physicalId)
        return {
          kind: "shared",
          reference: {
            kind: "catalog",
            artifactId: a.id,
            artifactRef: a.artifact_ref,
            digest: grant.root.digest,
          },
        };
      if (!p) unresolved = true;
    } catch {
      unresolved = true;
    }
  }
  const lineages = await db.all<{
    owner_id: string;
    operation_id: string;
    replica_id: string;
    target_ref: string;
    prepared_json: string;
    verified_json: string | null;
  }>(
    `SELECT l.* FROM checkout_storage_system_lineages l JOIN checkout_storage_operations o ON o.owner_id=l.owner_id AND o.id=l.operation_id
    WHERE o.state<>'failed' AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=l.owner_id AND gc.replica_id=l.replica_id)
      AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants g WHERE g.owner_id=l.owner_id AND g.replica_id=l.replica_id AND g.proof_json IS NOT NULL)
      AND NOT (l.owner_id=? AND l.replica_id=?) AND EXISTS(SELECT 1 FROM json_each(l.prepared_json,'$.original.objects') a WHERE json_extract(a.value,'$.digest')=?)`,
    [grant.ownerId, grant.replicaId, grant.root.digest],
  );
  for (const l of lineages) {
    const p = RegistryClosureProofSchema.parse(
      JSON.parse(l.prepared_json).original,
    );
    if (await matching(l.target_ref, p.objects)) {
      if (!l.verified_json) return { kind: "pending" };
      return {
        kind: "shared",
        reference: {
          kind: "lineage",
          ownerId: l.owner_id,
          operationId: l.operation_id,
          replicaId: l.replica_id,
        },
      };
    }
  }
  // Pending publications are not durable shared references yet. They block only
  // physical deletion until their original plans and readback have settled.
  const queued = await db.all<{ target_ref: string; target_json: string }>(
    `SELECT t.target_ref,t.target_json FROM checkout_storage_archive_targets t JOIN checkout_storage_operations o ON o.owner_id=t.owner_id AND o.id=t.operation_id
    WHERE o.state NOT IN ('completed','failed') AND EXISTS(SELECT 1 FROM json_each(t.target_json,'$.objects') a WHERE json_extract(a.value,'$.digest')=?)`,
    [grant.root.digest],
  );
  for (const q of queued)
    if (await matching(q.target_ref, JSON.parse(q.target_json).objects))
      return { kind: "pending" };
  // The existing archive pins protect the actual known original DAG. An
  // unrelated unplanned request is not a global GC stop; a later publication
  // of an identical new root uses the receiver's shared writer exclusion.
  if (
    await db.get(
      `WITH RECURSIVE pending(owner_id,id) AS (
    SELECT p.owner_id,p.version_id FROM checkout_storage_pins p JOIN checkout_storage_operations o ON o.owner_id=p.owner_id AND o.id=p.pin_id
    WHERE o.kind='archive' AND o.state NOT IN ('completed','failed') AND o.plan_json IS NULL
    UNION SELECT p.owner_id,p.parent_id FROM checkout_storage_parents p JOIN pending a ON a.owner_id=p.owner_id AND a.id=p.child_id
    ) SELECT 1 FROM pending p JOIN checkout_storage_versions v ON v.owner_id=p.owner_id AND v.id=p.id
    WHERE EXISTS(SELECT 1 FROM json_each(v.digests_json) d WHERE d.value=?) LIMIT 1`,
      [grant.root.digest],
    )
  )
    return { kind: "pending" };
  return unresolved ? { kind: "pending" } : { kind: "unshared" };
}
function witness(reference: Reference): { sql: string; args: string[] } {
  if (reference.kind === "replica")
    return {
      sql: `EXISTS(SELECT 1 FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.id=? AND r.kind='registry'
    AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id)
    AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id AND g.proof_json IS NOT NULL))`,
      args: [reference.ownerId, reference.replicaId],
    };
  if (reference.kind === "catalog")
    return {
      sql: "EXISTS(SELECT 1 FROM image_artifacts WHERE id=? AND artifact_ref=? AND content_digest=?)",
      args: [reference.artifactId, reference.artifactRef, reference.digest],
    };
  return {
    sql: `EXISTS(SELECT 1 FROM checkout_storage_system_lineages l JOIN checkout_storage_operations o ON o.owner_id=l.owner_id AND o.id=l.operation_id WHERE l.owner_id=? AND l.operation_id=? AND l.replica_id=? AND o.state<>'failed' AND l.verified_json IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas g WHERE g.owner_id=l.owner_id AND g.replica_id=l.replica_id)
    AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants g WHERE g.owner_id=l.owner_id AND g.replica_id=l.replica_id AND g.proof_json IS NOT NULL))`,
    args: [reference.ownerId, reference.operationId, reference.replicaId],
  };
}
export async function reconcileRegistryReclaim(
  db: Storage,
  scope: Scope,
  port: RegistryReclaimPort,
  makeId: () => string = randomUUID,
): Promise<RegistryReclaimProof | undefined> {
  const replica = await original(db, scope);
  if (!replica) throw fail();
  const closure = RegistryClosureProofSchema.parse(
    JSON.parse(replica.evidence_json),
  );
  if (closure.replicaId !== scope.replicaId) throw fail();
  const physicalId = (await port.resolve(scope.targetRef, closure.root.source))
    .identity;
  if (!physicalId) throw fail();
  let stored = await find(db, scope.ownerId, scope.replicaId);
  if (!stored) {
    const grant: RegistryReclaimGrant = {
      ...scope,
      grantId: makeId(),
      root: closure.root,
      physicalId,
    };
    await db.run(
      `INSERT INTO checkout_storage_registry_reclaim_grants(owner_id,version_id,replica_id,claim_id,grant_id,physical_id,digest,grant_json)
      SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims c JOIN checkout_storage_replicas r ON r.owner_id=c.owner_id AND r.version_id=c.version_id
      WHERE c.owner_id=? AND c.id=? AND c.receipt_json IS NULL AND r.id=? AND r.evidence_json=? AND r.location_ref=?) ON CONFLICT DO NOTHING`,
      [
        scope.ownerId,
        scope.versionId,
        scope.replicaId,
        scope.claimId,
        grant.grantId,
        physicalId,
        closure.root.digest,
        json(grant),
        scope.ownerId,
        scope.claimId,
        scope.replicaId,
        replica.evidence_json,
        scope.targetRef,
      ],
    );
    stored = await find(db, scope.ownerId, scope.replicaId);
  }
  if (!stored) throw fail();
  const grant = JSON.parse(stored.grant_json) as RegistryReclaimGrant;
  if (
    json({
      ...scope,
      grantId: grant.grantId,
      root: closure.root,
      physicalId,
    }) !== stored.grant_json
  )
    throw fail();
  if (stored.proof_json)
    return JSON.parse(stored.proof_json) as RegistryReclaimProof;
  const state = await decision(db, grant, port);
  let proof: RegistryReclaimProof;
  if (state.kind === "pending") return undefined;
  if (state.kind === "shared") {
    if (
      await db.get(
        "SELECT 1 FROM checkout_storage_registry_delete_intents WHERE owner_id=? AND grant_id=?",
        [scope.ownerId, grant.grantId],
      )
    )
      return undefined;
    proof = {
      kind: "detached",
      grant,
      evidenceId: makeId(),
      retained: state.reference,
    };
    const condition = witness(state.reference);
    const updated = await db.run(
      "UPDATE checkout_storage_registry_reclaim_grants SET proof_json=? WHERE owner_id=? AND replica_id=? AND grant_json=? AND proof_json IS NULL AND " +
        condition.sql,
      [
        json(proof),
        scope.ownerId,
        scope.replicaId,
        stored.grant_json,
        ...condition.args,
      ],
    );
    if (updated.changes !== 1n) {
      const current = await find(db, scope.ownerId, scope.replicaId);
      return current?.proof_json
        ? (JSON.parse(current.proof_json) as RegistryReclaimProof)
        : undefined;
    }
    return proof;
  }
  const revalidate = async () =>
    !!(await original(db, scope)) &&
    (await decision(db, grant, port)).kind === "unshared";
  const received = await port.reconcile(grant, revalidate);
  if (received.kind !== "absent") return undefined;
  if (
    json(received.grant) !== json(grant) ||
    !received.evidenceId ||
    !(await revalidate())
  )
    throw fail();
  proof = received;
  const update = await db.run(
    "UPDATE checkout_storage_registry_reclaim_grants SET proof_json=? WHERE owner_id=? AND replica_id=? AND grant_json=? AND proof_json IS NULL",
    [json(proof), scope.ownerId, scope.replicaId, stored.grant_json],
  );
  if (
    update.changes !== 1n &&
    (await find(db, scope.ownerId, scope.replicaId))?.proof_json !== json(proof)
  )
    throw fail();
  return proof;
}
export async function confirmedRegistryReclaim(
  db: Storage,
  scope: Scope,
  evidenceId: string,
  kind: "absent" | "detached",
): Promise<boolean> {
  const stored = await find(db, scope.ownerId, scope.replicaId);
  if (!stored?.proof_json) return false;
  const proof = JSON.parse(stored.proof_json) as RegistryReclaimProof;
  const grant = proof.grant;
  return (
    proof.kind === kind &&
    proof.evidenceId === evidenceId &&
    json(grant) === stored.grant_json &&
    grant.ownerId === scope.ownerId &&
    grant.versionId === scope.versionId &&
    grant.replicaId === scope.replicaId &&
    grant.claimId === scope.claimId &&
    grant.targetRef === scope.targetRef
  );
}
