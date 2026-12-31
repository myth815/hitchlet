import { isDeepStrictEqual } from "node:util";
import { OciDigestSchema } from "@hitchlet/contracts";
import {
  RegistryClosureProofSchema,
  RegistryObjectRefSchema,
  type RegistryClosureProof,
  type RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { Storage } from "./index.js";

export type DockerSystemLineageIdentity = {
  ownerId: string;
  operationId: string;
  versionId: string;
  targetReplicaId: string;
  targetRef: string;
};
export type PreparedDockerSystemLineage = DockerSystemLineageIdentity & {
  sourceRef: string;
  acceptedArtifactDigest: string;
  accepted: {
    imageVersionId: string;
    artifactDigest: string;
    platformManifestDigest?: string;
  };
  original: RegistryClosureProof;
  derivedRoot: RegistryObjectRef;
  selection: unknown;
  plan: unknown;
};
export type VerifiedDockerSystemLineage = PreparedDockerSystemLineage & {
  archive: RegistryClosureProof;
  relation: unknown;
};
type Row = { prepared_json: string; verified_json: string | null };
const fail = () =>
  new CheckoutStorageError("conflict", "system_archive_lineage_mismatch");
const rootEqual = (a: RegistryObjectRef, b: RegistryObjectRef) =>
  a.source === b.source && a.digest === b.digest && a.sizeBytes === b.sizeBytes;
const immutableProof = (p: RegistryClosureProof) => ({
  operationId: p.operationId,
  replicaId: p.replicaId,
  root: p.root,
  objects: p.objects
    .map((o) => JSON.stringify([o.source, o.digest, o.sizeBytes]))
    .sort(),
});
const immutablePrepared = (p: PreparedDockerSystemLineage) => ({
  ...p,
  original: immutableProof(p.original),
});
const immutableVerified = (p: VerifiedDockerSystemLineage) => ({
  ...immutablePrepared(p),
  archive: immutableProof(p.archive),
});

async function row(db: Storage, key: DockerSystemLineageIdentity) {
  return db.get<Row>(
    "SELECT prepared_json,verified_json FROM checkout_storage_system_lineages WHERE owner_id=? AND operation_id=? AND version_id=? AND replica_id=? AND target_ref=?",
    [
      key.ownerId,
      key.operationId,
      key.versionId,
      key.targetReplicaId,
      key.targetRef,
    ],
  );
}
export async function readPreparedDockerSystemLineage(
  db: Storage,
  key: DockerSystemLineageIdentity,
): Promise<PreparedDockerSystemLineage | undefined> {
  const found = await row(db, key);
  return (
    found && (JSON.parse(found.prepared_json) as PreparedDockerSystemLineage)
  );
}
export async function readVerifiedDockerSystemLineage(
  db: Storage,
  key: DockerSystemLineageIdentity,
): Promise<VerifiedDockerSystemLineage | undefined> {
  const found = await row(db, key);
  return found?.verified_json
    ? (JSON.parse(found.verified_json) as VerifiedDockerSystemLineage)
    : undefined;
}
/** The exact owned saved system source participates in the original live archive pin. */
export async function prepareDockerSystemLineage(
  db: Storage,
  input: PreparedDockerSystemLineage,
): Promise<void> {
  const original = RegistryClosureProofSchema.parse(input.original),
    root = RegistryObjectRefSchema.parse(input.derivedRoot);
  if (
    original.root.source !== "artifact" ||
    original.root.digest !==
      OciDigestSchema.parse(input.acceptedArtifactDigest) ||
    input.accepted.artifactDigest !== input.acceptedArtifactDigest ||
    original.operationId !== input.operationId ||
    root.source !== "delta"
  )
    throw fail();
  const exact = await db.get<{ digests_json: string; view_json: string }>(
    `
    SELECT v.digests_json,v.view_json FROM checkout_storage_versions v
    JOIN checkout_storage_operations o ON o.owner_id=v.owner_id AND o.id=? AND o.kind='archive' AND o.state<>'completed' AND o.state<>'failed'
    JOIN checkout_storage_pins p ON p.owner_id=v.owner_id AND p.pin_id=o.id AND p.version_id=v.id
    JOIN checkout_storage_replicas r ON r.owner_id=v.owner_id AND r.version_id=v.id AND r.id=? AND r.kind='local'
    WHERE v.owner_id=? AND v.id=? AND v.kind='system'
       AND EXISTS(SELECT 1 FROM json_each(o.request_json,'$.versionIds') requested WHERE requested.value=v.id)
       AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaim_claims g WHERE g.owner_id=v.owner_id AND g.version_id=v.id)`,
    [input.operationId, input.sourceRef, input.ownerId, input.versionId],
  );
  if (
    !exact ||
    !(JSON.parse(exact.digests_json) as string[]).includes(
      input.acceptedArtifactDigest,
    ) ||
    JSON.parse(exact.view_json).imageVersionId !== input.accepted.imageVersionId
  )
    throw fail();
  const old = await readPreparedDockerSystemLineage(db, input);
  if (old) {
    if (!isDeepStrictEqual(immutablePrepared(old), immutablePrepared(input)))
      throw fail();
    return;
  }
  await db.run(
    "INSERT INTO checkout_storage_system_lineages(owner_id,operation_id,version_id,replica_id,target_ref,source_ref,prepared_json) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
    [
      input.ownerId,
      input.operationId,
      input.versionId,
      input.targetReplicaId,
      input.targetRef,
      input.sourceRef,
      JSON.stringify(input),
    ],
  );
  const committed = await readPreparedDockerSystemLineage(db, input);
  if (
    !committed ||
    !isDeepStrictEqual(immutablePrepared(committed), immutablePrepared(input))
  )
    throw fail();
}
/** Only the frozen original target and exact separately verified delta can finish lineage. */
export async function verifyDockerSystemLineage(
  db: Storage,
  input: VerifiedDockerSystemLineage,
): Promise<void> {
  const { archive, relation, ...prepared } = input;
  const stored = await readPreparedDockerSystemLineage(db, input);
  const proof = RegistryClosureProofSchema.parse(archive);
  if (
    !stored ||
    !isDeepStrictEqual(
      immutablePrepared(stored),
      immutablePrepared(prepared),
    ) ||
    proof.operationId !== input.operationId ||
    proof.replicaId !== input.targetReplicaId ||
    !rootEqual(proof.root, input.derivedRoot) ||
    !relation
  )
    throw fail();
  const facts = relation as {
    ownerId?: string;
    versionId?: string;
    operationId?: string;
    imageVersionId?: string;
    original?: { replicaId: string; root: RegistryObjectRef };
    replacement?: { replicaId: string; root: RegistryObjectRef };
  };
  if (
    facts.ownerId !== input.ownerId ||
    facts.versionId !== input.versionId ||
    facts.operationId !== input.operationId ||
    facts.imageVersionId !== input.accepted.imageVersionId ||
    !facts.original ||
    facts.original.replicaId !== input.original.replicaId ||
    !rootEqual(facts.original.root, input.original.root) ||
    !facts.replacement ||
    facts.replacement.replicaId !== input.targetReplicaId ||
    !rootEqual(facts.replacement.root, proof.root)
  )
    throw fail();
  const existing = await readVerifiedDockerSystemLineage(db, input);
  if (existing) {
    if (
      !isDeepStrictEqual(immutableVerified(existing), immutableVerified(input))
    )
      throw fail();
    return;
  }
  const result = await db.run(
    `UPDATE checkout_storage_system_lineages SET verified_json=? WHERE owner_id=? AND operation_id=? AND version_id=? AND replica_id=? AND target_ref=? AND verified_json IS NULL
    AND EXISTS(SELECT 1 FROM checkout_storage_archive_targets t WHERE t.owner_id=? AND t.operation_id=? AND t.version_id=? AND t.replica_id=? AND t.target_ref=? AND t.source_ref=? AND t.proof_json IS NULL AND t.claim_id IS NOT NULL AND t.claim_until_ms>?
      AND json_extract(t.target_json,'$.root.digest')=? AND json_extract(t.target_json,'$.root.source')=? AND json_extract(t.target_json,'$.root.sizeBytes')=?)`,
    [
      JSON.stringify(input),
      input.ownerId,
      input.operationId,
      input.versionId,
      input.targetReplicaId,
      input.targetRef,
      input.ownerId,
      input.operationId,
      input.versionId,
      input.targetReplicaId,
      input.targetRef,
      input.sourceRef,
      Date.now(),
      proof.root.digest,
      proof.root.source,
      proof.root.sizeBytes,
    ],
  );
  if (result.changes !== 1n) throw fail();
}
