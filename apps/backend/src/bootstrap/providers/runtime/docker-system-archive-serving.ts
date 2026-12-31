import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ArtifactRegistryCredentialSchema,
  ArtifactRepositorySchema,
  OciDigestSchema,
} from "@hitchlet/contracts";
import {
  RegistryClosureProofSchema,
  type RegistryClosureProof,
  type RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import {
  ArtifactRegistryError,
  DistributionRepository,
  copyClosure,
  registryPinTag,
  verifyReplicaClosure,
  type OciContentRepository,
  type OciManifest,
} from "@hitchlet/oci-client";
import type { StoredDiskVersion } from "@hitchlet/resources/checkout-storage";
import type { SecretReader } from "@hitchlet/runtime-client";
import type { Storage } from "@hitchlet/sqlite";
import {
  prepareDockerSystemLineage,
  readPreparedDockerSystemLineage,
  readVerifiedDockerSystemLineage,
  verifyDockerSystemLineage,
  type DockerSystemLineageIdentity,
  type PreparedDockerSystemLineage,
} from "@hitchlet/sqlite/checkout-system-lineage";
import type { RegistryRepositoryResolver } from "@hitchlet/images";
import type { CheckoutRegistryTargets } from "./checkout-registry-targets.js";
import type { NativeArchiveSelection } from "./device-native-archive-source.js";
import type { ArchivePlan } from "./registry-upload-tasks.js";
import { verifyDockerSystemArchiveLineage } from "./docker-system-archive-lineage.js";

type NativeSystemArchivePlan = ArchivePlan & { manifest: RegistryObjectRef };
export interface DockerSystemLineagePort {
  prepare(input: {
    ownerId: string;
    operationId: string;
    version: StoredDiskVersion;
    targetRef: string;
    targetReplicaId: string;
    selection: NativeArchiveSelection;
    plan: NativeSystemArchivePlan;
  }): Promise<void>;
  verify(
    input: DockerSystemLineageIdentity & { archive: RegistryClosureProof },
  ): Promise<void>;
}
const invalid = () => new ArtifactRegistryError("artifact_invalid");
const missing = () => new ArtifactRegistryError("artifact_missing");
const sameRoot = (a: RegistryObjectRef, b: RegistryObjectRef) =>
  a.source === b.source && a.digest === b.digest && a.sizeBytes === b.sizeBytes;
const closed = (
  a: readonly RegistryObjectRef[],
  b: readonly RegistryObjectRef[],
) => a.length === b.length && a.every((x) => b.some((y) => sameRoot(x, y)));
const rootOf = (manifest: OciManifest): RegistryObjectRef => ({
  source: "artifact",
  digest: manifest.descriptor.digest,
  sizeBytes: manifest.descriptor.size,
});
function originalReplicaId(targetReplicaId: string) {
  const bytes = createHash("sha256")
    .update("checkout-original:" + targetReplicaId)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 0x50;
  bytes[8] = (bytes[8]! & 63) | 0x80;
  const hex = bytes.toString("hex");
  return (
    hex.slice(0, 8) +
    "-" +
    hex.slice(8, 12) +
    "-" +
    hex.slice(12, 16) +
    "-" +
    hex.slice(16, 20) +
    "-" +
    hex.slice(20)
  );
}

const stableArchiveFacts = (proof: RegistryClosureProof) => ({
  operationId: proof.operationId,
  replicaId: proof.replicaId,
  root: proof.root,
  objects: proof.objects
    .map((o) => JSON.stringify([o.source, o.digest, o.sizeBytes]))
    .sort(),
});

async function document(
  repo: OciContentRepository,
  kind: "manifest" | "blob",
  object: RegistryObjectRef,
): Promise<Uint8Array> {
  if (object.sizeBytes < 1 || object.sizeBytes > 4 * 1024 * 1024)
    throw invalid();
  if (kind === "manifest") return (await repo.manifest(object.digest)).bytes;
  const stream = repo.openBlob({
    digest: OciDigestSchema.parse(object.digest),
    size: object.sizeBytes,
    mediaType: "application/octet-stream",
  });
  const reader = stream.getReader();
  const buffers: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > object.sizeBytes) throw invalid();
      buffers.push(Buffer.from(next.value));
    }
    if (length !== object.sizeBytes) throw invalid();
    return Buffer.concat(buffers);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only an already operator-configured exact source is used for a missing accepted image root. */
async function originalSource(
  db: Storage,
  secrets: SecretReader | undefined,
  ref: string,
  digest: string,
) {
  if (!ref.endsWith("@" + digest)) throw invalid();
  const name = ref.slice(0, -(digest.length + 1)),
    slash = name.indexOf("/");
  if (slash < 1) throw missing();
  const host = name.slice(0, slash),
    repo = ArtifactRepositorySchema.parse(
      name.slice(slash + 1).replace(/:[^/]+$/u, ""),
    );
  const sources = await db.all<{
    origin: string;
    credential_ref: string | null;
  }>("SELECT origin,credential_ref FROM artifact_sources ORDER BY id");
  const matches = sources.filter((s) => new URL(s.origin).host === host);
  if (matches.length !== 1) throw missing();
  const source = matches[0]!;
  if (source.credential_ref && !secrets)
    throw new ArtifactRegistryError("registry_auth_required");
  const credential = source.credential_ref
    ? ArtifactRegistryCredentialSchema.parse(
        JSON.parse(await secrets!.get(source.credential_ref)),
      )
    : undefined;
  return new DistributionRepository(source.origin, repo, credential);
}

async function acceptedImage(db: Storage, version: StoredDiskVersion) {
  if (
    version.view.kind !== "system" ||
    version.platform?.kind !== "container" ||
    version.platform.os !== "linux"
  )
    throw invalid();
  // The inherited immutable source digest is recorded by the original admission, not guessed from the normalized saved OCI manifest.
  const digest = OciDigestSchema.parse(
    version.digests.find((d) => OciDigestSchema.safeParse(d).success),
  );
  const rows = await db.all<{ artifact_ref: string; content_digest: string }>(
    "SELECT artifact_ref,content_digest FROM image_artifacts WHERE image_version_id=? AND backend_kind='docker' AND environment_kind='container' AND guest_os=? AND architecture=? AND content_digest=?",
    [
      version.view.imageVersionId,
      version.platform.os,
      version.platform.architecture,
      digest,
    ],
  );
  const refs = [...new Set(rows.map((r) => r.artifact_ref))];
  if (refs.length !== 1 || !refs[0]!.endsWith("@" + digest)) throw missing();
  return {
    imageVersionId: version.view.imageVersionId,
    artifactDigest: digest,
    artifactRef: refs[0]!,
    platform: version.platform,
  };
}

async function ensureOriginal(
  db: Storage,
  targets: CheckoutRegistryTargets,
  secrets: SecretReader | undefined,
  targetRef: string,
  accepted: Awaited<ReturnType<typeof acceptedImage>>,
) {
  const target = await targets.repository(targetRef, "artifact");
  let manifest: OciManifest, objects: readonly RegistryObjectRef[];
  try {
    manifest = await target.manifest(registryPinTag(accepted.artifactDigest));
    if (manifest.descriptor.digest !== accepted.artifactDigest) throw invalid();
    objects = await verifyReplicaClosure(rootOf(manifest), (kind) =>
      targets.repository(targetRef, kind),
    );
  } catch (error) {
    if (
      !(error instanceof ArtifactRegistryError) ||
      error.reason !== "artifact_missing"
    )
      throw error;
    try {
      // The same configured target may already contain the immutable artifact without a Storage pin.
      manifest = await target.manifest(accepted.artifactDigest);
      if (manifest.descriptor.digest !== accepted.artifactDigest)
        throw invalid();
      await copyClosure(target, target, manifest);
    } catch (again) {
      if (
        !(again instanceof ArtifactRegistryError) ||
        again.reason !== "artifact_missing"
      )
        throw again;
      const source = await originalSource(
        db,
        secrets,
        accepted.artifactRef,
        accepted.artifactDigest,
      );
      manifest = await source.manifest(accepted.artifactDigest);
      if (manifest.descriptor.digest !== accepted.artifactDigest)
        throw invalid();
      await copyClosure(source, target, manifest);
    }
    objects = await verifyReplicaClosure(rootOf(manifest), (kind) =>
      targets.repository(targetRef, kind),
    );
  }
  let platformManifestDigest: string | undefined;
  if ("manifests" in manifest.document) {
    const entries =
      (
        JSON.parse(manifest.bytes.toString("utf8")) as {
          manifests?: {
            digest: string;
            platform?: { os: string; architecture: string };
          }[];
        }
      ).manifests ?? [];
    const selected = entries.filter(
      (e) =>
        e.platform?.os === accepted.platform.os &&
        e.platform.architecture === accepted.platform.architecture,
    );
    if (selected.length !== 1) throw invalid();
    platformManifestDigest = OciDigestSchema.parse(selected[0]!.digest);
  }
  return { root: rootOf(manifest), objects, platformManifestDigest };
}

function replayVersion(
  prepared: PreparedDockerSystemLineage,
  version: StoredDiskVersion,
) {
  if (
    version.view.kind !== "system" ||
    version.view.versionId !== prepared.versionId ||
    version.view.imageVersionId !== prepared.accepted.imageVersionId ||
    !version.digests.includes(prepared.acceptedArtifactDigest)
  )
    throw invalid();
  return {
    view: {
      versionId: version.view.versionId,
      imageVersionId: version.view.imageVersionId,
    },
    digests: version.digests,
  };
}

/** Verify the original closure at its configured target and the exact normalized derived archive separately. */
async function verifiedRelation(
  prepared: PreparedDockerSystemLineage,
  version: StoredDiskVersion,
  archive: RegistryClosureProof,
  repository: RegistryRepositoryResolver,
) {
  if (
    !sameRoot(archive.root, prepared.derivedRoot) ||
    archive.replicaId !== prepared.targetReplicaId ||
    archive.operationId !== prepared.operationId
  )
    throw invalid();
  const original = RegistryClosureProofSchema.parse(prepared.original);
  const fresh = await verifyReplicaClosure(
    original.root,
    (source) => repository(prepared.targetRef, source),
    original.objects,
  );
  if (!closed(original.objects, fresh)) throw invalid();
  return verifyDockerSystemArchiveLineage(
    {
      accepted: prepared.accepted,
      savedVersion: replayVersion(prepared, version),
      original,
      selection: prepared.selection as NativeArchiveSelection,
      plan: prepared.plan as NativeSystemArchivePlan,
      targetReplicaId: prepared.targetReplicaId,
      archive,
    },
    {
      original: async (kind, obj) =>
        document(await repository(prepared.targetRef, obj.source), kind, obj),
      archive: async (kind, obj) =>
        document(await repository(prepared.targetRef, obj.source), kind, obj),
    },
  );
}

export function createDockerSystemArchiveLineagePort(
  db: Storage,
  targets: CheckoutRegistryTargets,
  secrets: SecretReader | undefined,
): DockerSystemLineagePort {
  return {
    async prepare(input) {
      const {
        ownerId,
        operationId,
        version,
        targetRef,
        targetReplicaId,
        selection,
        plan,
      } = input;
      if (
        version.view.kind !== "system" ||
        selection.replica.ownerId !== ownerId ||
        selection.replica.versionId !== version.view.versionId ||
        selection.operationId !== operationId ||
        plan.operationId !== operationId ||
        plan.sourceRef !== selection.sourceRef ||
        plan.manifest.source !== "delta" ||
        !selection.dockerImage
      )
        throw invalid();
      const key = {
        ownerId,
        operationId,
        versionId: version.view.versionId,
        targetRef,
        targetReplicaId,
      };
      const old = await readPreparedDockerSystemLineage(db, key);
      if (old) {
        if (
          !isDeepStrictEqual(old.selection, selection) ||
          !isDeepStrictEqual(old.plan, plan)
        )
          throw invalid();
        return;
      }
      // Check the actual pinned owner source before the potentially large original Registry transfer.
      const authorized = await db.get(
        "SELECT 1 FROM checkout_storage_versions v JOIN checkout_storage_pins p ON p.owner_id=v.owner_id AND p.version_id=v.id AND p.pin_id=? JOIN checkout_storage_replicas r ON r.owner_id=v.owner_id AND r.version_id=v.id AND r.id=? WHERE v.owner_id=? AND v.id=? AND r.kind='local' AND v.kind='system' AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions gc WHERE gc.owner_id=r.owner_id AND gc.replica_id=r.id)",
        [operationId, selection.sourceRef, ownerId, key.versionId],
      );
      if (!authorized) throw invalid();
      const accepted = await acceptedImage(db, version),
        original = await ensureOriginal(
          db,
          targets,
          secrets,
          targetRef,
          accepted,
        );
      const artifactProof = RegistryClosureProofSchema.parse({
        operationId,
        replicaId: originalReplicaId(targetReplicaId),
        root: original.root,
        objects: original.objects,
        verifiedAtMs: Date.now(),
      });
      await prepareDockerSystemLineage(db, {
        ...key,
        sourceRef: selection.sourceRef,
        acceptedArtifactDigest: accepted.artifactDigest,
        accepted: {
          imageVersionId: accepted.imageVersionId,
          artifactDigest: accepted.artifactDigest,
          ...(original.platformManifestDigest && {
            platformManifestDigest: original.platformManifestDigest,
          }),
        },
        original: artifactProof,
        derivedRoot: plan.manifest,
        selection,
        plan,
      });
    },
    async verify(input) {
      const prepared = await readPreparedDockerSystemLineage(db, input);
      if (!prepared) throw invalid();
      const item = await db.get<{
        view_json: string;
        digests_json: string;
        platform_json: string | null;
        charged_bytes: bigint;
      }>(
        "SELECT view_json,digests_json,platform_json,charged_bytes FROM checkout_storage_versions WHERE owner_id=? AND id=? AND kind='system'",
        [input.ownerId, input.versionId],
      );
      if (!item) throw invalid();
      const version = {
        view: JSON.parse(item.view_json),
        digests: JSON.parse(item.digests_json),
        chargedBytes: Number(item.charged_bytes),
        ...(item.platform_json && { platform: JSON.parse(item.platform_json) }),
      } as StoredDiskVersion;
      const relation = await verifiedRelation(
        prepared,
        version,
        input.archive,
        targets.repository,
      );
      const existing = await readVerifiedDockerSystemLineage(db, input);
      if (existing) {
        if (
          !isDeepStrictEqual(
            stableArchiveFacts(existing.archive),
            stableArchiveFacts(input.archive),
          ) ||
          !isDeepStrictEqual(existing.relation, relation)
        )
          throw invalid();
        return;
      }
      await verifyDockerSystemLineage(db, {
        ...prepared,
        archive: input.archive,
        relation,
      });
    },
  };
}

/** Revalidate the separate original closure for the owner Registry read without altering the exported delta closure. */
export async function assertVerifiedDockerSystemArchiveLineage(
  db: Storage,
  key: DockerSystemLineageIdentity,
  version: StoredDiskVersion,
  archive: RegistryClosureProof,
  repository: RegistryRepositoryResolver,
) {
  const stored = await readVerifiedDockerSystemLineage(db, key);
  if (
    !stored ||
    !isDeepStrictEqual(
      stableArchiveFacts(stored.archive),
      stableArchiveFacts(archive),
    )
  )
    throw invalid();
  const relation = await verifiedRelation(stored, version, archive, repository);
  if (!isDeepStrictEqual(stored.relation, relation)) throw invalid();
  return stored.acceptedArtifactDigest;
}
