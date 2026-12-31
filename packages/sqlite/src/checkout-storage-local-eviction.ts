import { randomUUID } from "node:crypto";
import type { RegistryClosureProof } from "@hitchlet/contracts/internal";
import { RegistryClosureProofSchema } from "@hitchlet/contracts/internal";
import {
  CheckoutStorageError,
  type LocalCapturedReplica,
  type StorageReclaimGrant,
  type StorageReclaimOutcome,
  type StorageReleaseAuthority,
} from "@hitchlet/resources/checkout-storage";
import type { Storage } from "./index.js";
import type { Statement } from "./protocol.js";
const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x).sort(([a], [b]) => a.localeCompare(b)),
        )
      : x,
  );
const fail = () =>
  new CheckoutStorageError("conflict", "local_eviction_authority_mismatch");
type Replica = {
  id: string;
  version_id: string;
  location_ref: string;
  evidence_json: string;
};
type Ancestor = {
  versionId: string;
  parentVersionIds: readonly string[];
  kind: "workspace" | "system";
  digests: readonly string[];
};
export type LocalEvictionAlternate = {
  ownerId: string;
  versionId: string;
  replicaId: string;
  targetRef: string;
  closure: RegistryClosureProof;
  ancestors: readonly Ancestor[];
};
export type LocalEvictionQualification = {
  alternate: LocalEvictionAlternate;
  evidenceId: string;
  restoreEvidenceId: string;
  placementEvidenceId: string;
};
export interface StorageLocalEvictionPort {
  verifyReleased(
    ownerId: string,
    origin: StorageReleaseAuthority,
  ): Promise<boolean>;
  reconcile(grant: StorageReclaimGrant): Promise<StorageReclaimOutcome>;
  /** Internal provider proof of real Registry-only restore and usable placement of this exact version lineage. */
  qualifyAlternate(
    alternate: LocalEvictionAlternate,
    prior?: LocalEvictionQualification,
  ): Promise<LocalEvictionQualification | undefined>;
}
type Claim = {
  claim_id: string;
  alternate_json: string;
  grant_json: string;
  proof_json: string | null;
};
const descendants = `WITH RECURSIVE children(id) AS (SELECT ? UNION SELECT p.child_id FROM checkout_storage_parents p JOIN children c ON c.id=p.parent_id WHERE p.owner_id=?)`;
const eligible = ` NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims g WHERE g.owner_id=? AND g.version_id=?)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_pins p JOIN children c ON c.id=p.version_id WHERE p.owner_id=?)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_content_pins p JOIN children c ON c.id=p.version_id JOIN installations i ON i.singleton=1 AND i.controller_epoch=p.controller_epoch WHERE p.owner_id=?)
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_replicas r JOIN children c ON c.id=r.version_id WHERE r.owner_id=? AND r.version_id<>? AND r.kind='local'
   AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=r.owner_id AND d.replica_id=r.id))
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_checkout_disks d JOIN children c ON c.id=d.version_id JOIN checkout_storage_checkpoints n ON n.owner_id=d.owner_id AND n.checkout_id=d.checkout_id
   WHERE d.owner_id=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_retired_checkpoints x WHERE x.owner_id=n.owner_id AND x.checkpoint_id=n.id))
 AND (EXISTS(SELECT 1 FROM checkout_storage_references r JOIN children c ON c.id=r.resource_id WHERE r.owner_id=? AND r.kind='version' AND r.released_at IS NULL)
   OR EXISTS(SELECT 1 FROM checkout_storage_references r JOIN checkout_storage_checkout_disks d ON d.owner_id=r.owner_id AND d.checkout_id=r.resource_id JOIN children c ON c.id=d.version_id
     WHERE r.owner_id=? AND r.kind='checkout' AND r.released_at IS NULL))`;
const scope = (owner: string, version: string) => [
  owner,
  version,
  owner,
  owner,
  owner,
  version,
  owner,
  owner,
  owner,
];
async function local(
  db: Storage,
  owner: string,
  version: string,
  replica: string,
) {
  return db.get<Replica>(
    `SELECT r.* FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.version_id=? AND r.id=? AND r.kind='local' AND json_type(r.evidence_json,'$.releaseAuthority')='object'
 AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)`,
    [owner, version, replica],
  );
}
async function alternateRows(
  db: Storage,
  owner: string,
  version: string,
): Promise<readonly LocalEvictionAlternate[]> {
  const rows = await db.all<Replica>(
    `SELECT r.* FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.version_id=? AND r.kind='registry'
   AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
   AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id)`,
    [owner, version],
  );
  const chain = await db.all<{
    id: string;
    view_json: string;
    digests_json: string;
  }>(
    `WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT p.parent_id FROM checkout_storage_parents p JOIN chain c ON c.id=p.child_id WHERE p.owner_id=?)
    SELECT v.id,v.view_json,v.digests_json FROM checkout_storage_versions v JOIN chain c ON c.id=v.id WHERE v.owner_id=? ORDER BY v.id`,
    [version, owner, owner],
  );
  const ancestors = chain.map((r) => {
    const v = JSON.parse(r.view_json);
    return {
      versionId: r.id,
      parentVersionIds: v.parentVersionIds,
      kind: v.kind,
      digests: JSON.parse(r.digests_json),
    } as Ancestor;
  });
  if (
    !ancestors.some((a) => a.versionId === version) ||
    ancestors.some((a) =>
      a.parentVersionIds.some(
        (id) => !ancestors.some((x) => x.versionId === id),
      ),
    )
  )
    throw fail();
  const out: LocalEvictionAlternate[] = [];
  for (const row of rows) {
    const closure = RegistryClosureProofSchema.parse(
      JSON.parse(row.evidence_json),
    );
    if (closure.replicaId !== row.id || closure.root.source === "snapshot")
      continue;
    const current = ancestors.find((a) => a.versionId === version)!;
    // Workspace deltas have a real dependency chain. Its exact same-target
    // ancestor root must be present; normalized full system images instead
    // require independent real restore qualification of their logical chain.
    let complete = true;
    if (current.kind === "workspace")
      for (const ancestor of ancestors.filter((a) => a.versionId !== version)) {
        const prior = await db.all<{ evidence_json: string }>(
          `SELECT r.evidence_json FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.version_id=? AND r.kind='registry' AND r.location_ref=?
        AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas d WHERE d.owner_id=r.owner_id AND d.replica_id=r.id)`,
          [owner, ancestor.versionId, row.location_ref],
        );
        if (
          !prior.some((p) => {
            const known = RegistryClosureProofSchema.parse(
              JSON.parse(p.evidence_json),
            );
            return known.objects.every((o) =>
              closure.objects.some((x) => json(x) === json(o)),
            );
          })
        ) {
          complete = false;
          break;
        }
      }
    if (complete)
      out.push({
        ownerId: owner,
        versionId: version,
        replicaId: row.id,
        targetRef: row.location_ref,
        closure,
        ancestors,
      });
  }
  return out;
}
async function currentClaim(db: Storage, owner: string, replica: string) {
  return db.get<Claim>(
    "SELECT claim_id,alternate_json,grant_json,proof_json FROM checkout_storage_local_evictions WHERE owner_id=? AND replica_id=?",
    [owner, replica],
  );
}
export async function reconcileLocalEviction(
  db: Storage,
  owner: string,
  version: string,
  replica: string,
  port: StorageLocalEvictionPort,
  makeId: () => string = randomUUID,
): Promise<boolean> {
  let existing = await currentClaim(db, owner, replica);
  let fresh: LocalEvictionQualification | undefined;
  if (existing) {
    const prior = JSON.parse(existing.grant_json) as StorageReclaimGrant;
    if (
      prior.ownerId !== owner ||
      prior.target.id !== version ||
      prior.replicaId !== replica ||
      prior.claimId !== existing.claim_id
    )
      throw fail();
    if (existing.proof_json) return true;
  }
  if (!existing) {
    const row = await local(db, owner, version, replica);
    if (!row) return false;
    const source = JSON.parse(row.evidence_json) as LocalCapturedReplica;
    if (
      !source.releaseAuthority ||
      source.replicaId !== replica ||
      source.locationRef !== row.location_ref ||
      !(await port.verifyReleased(owner, source.releaseAuthority))
    )
      return false;
    if (
      !(await db.get(descendants + " SELECT 1 WHERE " + eligible, [
        version,
        owner,
        ...scope(owner, version),
      ]))
    )
      return false;
    let verified: LocalEvictionQualification | undefined;
    for (const alternate of await alternateRows(db, owner, version)) {
      const proof = await port.qualifyAlternate(alternate);
      if (
        proof &&
        json(proof.alternate) === json(alternate) &&
        proof.evidenceId &&
        proof.restoreEvidenceId &&
        proof.placementEvidenceId
      ) {
        verified = proof;
        break;
      }
    }
    if (!verified) return false;
    fresh = verified;
    const claimId = makeId(),
      grant: StorageReclaimGrant = {
        ownerId: owner,
        claimId,
        grantId: makeId(),
        target: { kind: "version", id: version },
        replicaId: replica,
        locationRef: row.location_ref,
        origin: source.releaseAuthority,
      };
    const alternate = verified.alternate;
    const statement: Statement = {
      kind: "run",
      sql:
        descendants +
        ` INSERT INTO checkout_storage_local_evictions(owner_id,version_id,replica_id,claim_id,alternate_json,grant_json)
      SELECT ?,?,?,?,?,? WHERE ` +
        eligible +
        `
      AND EXISTS(SELECT 1 FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.version_id=? AND r.id=? AND r.kind='local' AND r.evidence_json=? AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id))
      AND EXISTS(SELECT 1 FROM checkout_storage_replicas r WHERE r.owner_id=? AND r.version_id=? AND r.id=? AND r.kind='registry' AND r.location_ref=? AND r.evidence_json=?
       AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)
       AND NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants g WHERE g.owner_id=r.owner_id AND g.replica_id=r.id))`,
      params: [
        version,
        owner,
        owner,
        version,
        replica,
        claimId,
        json(verified),
        json(grant),
        ...scope(owner, version),
        owner,
        version,
        replica,
        row.evidence_json,
        owner,
        version,
        alternate.replicaId,
        alternate.targetRef,
        json(alternate.closure),
      ],
      expectChanges: 1,
    };
    // Stored closure JSON is already canonicalized by the Storage ledger.
    try {
      await db.batchTransaction([
        statement,
        {
          kind: "run",
          sql: "INSERT INTO checkout_storage_native_reclaim_grants(owner_id,target_kind,target_id,replica_id,grant_id,grant_json) VALUES(?,'version',?,?,?,?)",
          params: [owner, version, replica, grant.grantId, json(grant)],
          expectChanges: 1,
        },
      ]);
    } catch (error) {
      existing = await currentClaim(db, owner, replica);
      if (!existing) return false;
    }
    existing = await currentClaim(db, owner, replica);
  }
  if (!existing) return false;
  if (existing.proof_json) return true;
  const grant = JSON.parse(existing.grant_json) as StorageReclaimGrant,
    qualified = JSON.parse(
      existing.alternate_json,
    ) as LocalEvictionQualification;
  if (
    grant.ownerId !== owner ||
    grant.target.id !== version ||
    grant.replicaId !== replica ||
    grant.claimId !== existing.claim_id
  )
    throw fail();
  const current = (await alternateRows(db, owner, version)).find(
    (a) => json(a) === json(qualified.alternate),
  );
  if (!current || !(await port.verifyReleased(owner, grant.origin)))
    return false;
  // A retried grant never substitutes another target/replica. Operational
  // qualification must still be available after a process/receiver restart.
  const refreshed = fresh ?? (await port.qualifyAlternate(current, qualified));
  if (
    !refreshed ||
    json(refreshed.alternate) !== json(current) ||
    !refreshed.evidenceId ||
    !refreshed.restoreEvidenceId ||
    !refreshed.placementEvidenceId
  )
    return false;
  const outcome = await port.reconcile(grant);
  if (outcome.kind !== "absent") return false;
  if (json(outcome.grant) !== json(grant) || !outcome.evidenceId) throw fail();
  const settled = [
    {
      kind: "run",
      sql: "UPDATE checkout_storage_native_reclaim_grants SET proof_json=? WHERE owner_id=? AND grant_id=? AND grant_json=? AND proof_json IS NULL",
      params: [json(outcome), owner, grant.grantId, json(grant)],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: "UPDATE checkout_storage_local_evictions SET proof_json=? WHERE owner_id=? AND replica_id=? AND grant_json=? AND proof_json IS NULL",
      params: [json(outcome), owner, replica, json(grant)],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: "INSERT INTO checkout_storage_reclaimed_replicas(owner_id,replica_id,claim_id,evidence_json) VALUES(?,?,?,?)",
      params: [
        owner,
        replica,
        grant.claimId,
        json({
          kind: "local",
          replicaId: replica,
          locationRef: grant.locationRef,
          evidenceId: outcome.evidenceId,
          verifiedAbsent: true,
          eviction: true,
        }),
      ],
      expectChanges: 1,
    },
  ] as const satisfies readonly Statement[];
  try {
    await db.batchTransaction(settled);
  } catch (error) {
    if ((await currentClaim(db, owner, replica))?.proof_json !== json(outcome))
      throw error;
  }
  return true;
}
