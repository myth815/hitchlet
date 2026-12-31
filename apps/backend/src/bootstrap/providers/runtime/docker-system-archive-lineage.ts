import { createHash } from "node:crypto";
import { OciDigestSchema, type Id } from "@hitchlet/contracts";
import type {
  RegistryClosureProof,
  RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import { ArtifactRegistryError } from "@hitchlet/oci-client";
import { z } from "zod";
import type { NativeArchiveSelection } from "./device-native-archive-source.js";
import { archiveObjectKey, type ArchivePlan } from "./registry-upload-tasks.js";

const nativeMediaType = "application/vnd.hitchlet.native-replica.v1+json";
const documentLimit = 4 * 1024 * 1024;
const descriptor = z.object({
  digest: OciDigestSchema,
  size: z.number().int().safe().nonnegative(),
  mediaType: z.string(),
});
const imageManifest = z.object({
  schemaVersion: z.literal(2),
  config: descriptor,
  layers: z.array(descriptor),
  artifactType: z.string().optional(),
});
const imageIndex = z.object({
  schemaVersion: z.literal(2),
  manifests: z.array(descriptor),
});
const imageConfig = z.object({
  os: z.string().min(1),
  architecture: z.string().min(1),
  variant: z.string().optional(),
  rootfs: z.object({
    type: z.literal("layers"),
    diff_ids: z.array(OciDigestSchema),
  }),
});
const nativeLayout = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("oci"),
  ociManifest: OciDigestSchema,
  parents: z.array(z.unknown()).length(0).optional(),
  parentVersionIds: z.array(z.string()).default([]),
  members: z.array(
    z.object({
      object: z.object({
        source: z.literal("delta"),
        digest: OciDigestSchema,
        sizeBytes: z.number().int().safe().nonnegative(),
      }),
    }),
  ),
});

type ReadRegistryDocument = (
  kind: "manifest" | "blob",
  object: RegistryObjectRef,
) => Promise<Uint8Array>;

type AcceptedSystemImage = Readonly<{
  imageVersionId: Id;
  artifactDigest: RegistryObjectRef["digest"];
  /** The platform manifest selected for the original image, when its root is an index. */
  platformManifestDigest?: RegistryObjectRef["digest"];
}>;

/** Links the admitted source to an independently verified, self-contained saved disk. */
export async function verifyDockerSystemArchiveLineage(
  input: Readonly<{
    accepted: AcceptedSystemImage;
    savedVersion: {
      view: { versionId: Id; imageVersionId: Id };
      digests: readonly string[];
    };
    original: RegistryClosureProof;
    selection: NativeArchiveSelection;
    plan: ArchivePlan & { readonly manifest: RegistryObjectRef };
    targetReplicaId: Id;
    archive: RegistryClosureProof;
  }>,
  read: Readonly<{
    original: ReadRegistryDocument;
    archive: ReadRegistryDocument;
  }>,
) {
  const { accepted, savedVersion, original, selection, plan, archive } = input;
  const saved = selection.dockerImage;
  const artifactDigest = OciDigestSchema.parse(accepted.artifactDigest);
  const selectedDigest = OciDigestSchema.parse(
    accepted.platformManifestDigest ?? artifactDigest,
  );
  if (
    !saved ||
    selection.replica.source !== "delta" ||
    savedVersion.view.versionId !== selection.replica.versionId ||
    savedVersion.view.imageVersionId !== accepted.imageVersionId ||
    !savedVersion.digests.includes(artifactDigest) ||
    original.root.source !== "artifact" ||
    original.root.digest !== artifactDigest ||
    archive.root.source !== "delta" ||
    plan.operationId !== selection.operationId ||
    plan.sourceRef !== selection.sourceRef ||
    plan.retainedParent !== undefined ||
    archive.operationId !== selection.operationId ||
    archive.replicaId !== input.targetReplicaId ||
    archiveObjectKey(archive.root) !== archiveObjectKey(plan.manifest)
  )
    throw new ArtifactRegistryError("artifact_invalid");

  const stored = closedObjects(archive);
  const planned = new Set(plan.objects.map(archiveObjectKey));
  if (
    planned.size !== plan.objects.length ||
    stored.size !== planned.size ||
    [...planned].some((key) => !stored.has(key))
  )
    throw new ArtifactRegistryError("artifact_invalid");

  const source = closedObjects(original);
  const originalDocument = await readDocument(
    read.original,
    "manifest",
    original.root,
  );
  const platform =
    selectedDigest === original.root.digest
      ? original.root
      : verifiedObject(
          source,
          "artifact",
          imageIndex
            .parse(originalDocument)
            .manifests.find((entry) => entry.digest === selectedDigest),
        );
  const base = imageManifest.parse(
    platform === original.root
      ? originalDocument
      : await readDocument(read.original, "manifest", platform),
  );
  const originalConfig = verifiedObject(source, "artifact", base.config);
  for (const layer of base.layers) verifiedObject(source, "artifact", layer);
  const baseConfig = imageConfig.parse(
    await readDocument(read.original, "blob", originalConfig),
  );

  const wrapper = imageManifest.parse(
    await readDocument(read.archive, "manifest", archive.root),
  );
  if (
    wrapper.artifactType !== nativeMediaType ||
    wrapper.config.mediaType !== nativeMediaType
  )
    throw new ArtifactRegistryError("artifact_invalid");
  const layout = nativeLayout.parse(
    await readDocument(
      read.archive,
      "blob",
      verifiedObject(stored, "delta", wrapper.config),
    ),
  );
  if (
    JSON.stringify(layout.parentVersionIds) !==
    JSON.stringify(saved.parentVersionIds)
  )
    throw new ArtifactRegistryError("artifact_invalid");
  const members = new Map(
    layout.members.map(({ object }) => [archiveObjectKey(object), object]),
  );
  const nativeManifest = layout.members.find(
    ({ object }) => object.digest === layout.ociManifest,
  )?.object;
  if (!nativeManifest || !stored.has(archiveObjectKey(nativeManifest)))
    throw new ArtifactRegistryError("artifact_invalid");
  const final = imageManifest.parse(
    await readDocument(read.archive, "manifest", nativeManifest),
  );
  const config = verifiedObject(members, "delta", final.config);
  // The exact platform manifest is Docker's image identifier on containerd stores;
  // classic stores identify its config. Both are members of this verified layout.
  if (
    (config.digest !== saved.imageId &&
      nativeManifest.digest !== saved.imageId) ||
    !stored.has(archiveObjectKey(config))
  )
    throw new ArtifactRegistryError("artifact_invalid");
  for (const layer of final.layers) {
    if (!stored.has(archiveObjectKey(verifiedObject(members, "delta", layer))))
      throw new ArtifactRegistryError("artifact_invalid");
  }
  const finalConfig = imageConfig.parse(
    await readDocument(read.archive, "blob", config),
  );
  const baseDiffIds = baseConfig.rootfs.diff_ids;
  const finalDiffIds = finalConfig.rootfs.diff_ids;
  if (
    baseDiffIds.length !== base.layers.length ||
    finalDiffIds.length !== final.layers.length ||
    baseConfig.os !== finalConfig.os ||
    baseConfig.architecture !== finalConfig.architecture ||
    (baseConfig.variant ?? "") !== (finalConfig.variant ?? "") ||
    baseDiffIds.some((layer, index) => finalDiffIds[index] !== layer)
  )
    throw new ArtifactRegistryError("artifact_invalid");

  return {
    ownerId: selection.replica.ownerId,
    versionId: selection.replica.versionId,
    operationId: selection.operationId,
    imageVersionId: accepted.imageVersionId,
    original: {
      replicaId: original.replicaId,
      root: original.root,
      platformManifest: platform,
      config: originalConfig,
    },
    replacement: {
      replicaId: archive.replicaId,
      root: archive.root,
      nativeManifest,
      config,
    },
    baseDiffIds,
  };
}

function closedObjects(proof: RegistryClosureProof) {
  if (!Number.isSafeInteger(proof.verifiedAtMs) || proof.verifiedAtMs <= 0)
    throw new ArtifactRegistryError("artifact_invalid");
  return new Map(
    [proof.root, ...proof.objects].map((object) => [
      archiveObjectKey(object),
      object,
    ]),
  );
}

function verifiedObject(
  objects: ReadonlyMap<string, RegistryObjectRef>,
  source: RegistryObjectRef["source"],
  entry: z.output<typeof descriptor> | undefined,
) {
  const object =
    entry &&
    objects.get(
      archiveObjectKey({ source, digest: entry.digest, sizeBytes: entry.size }),
    );
  if (!object) throw new ArtifactRegistryError("artifact_invalid");
  return object;
}

async function readDocument(
  read: ReadRegistryDocument,
  kind: "manifest" | "blob",
  object: RegistryObjectRef,
): Promise<unknown> {
  if (
    !Number.isSafeInteger(object.sizeBytes) ||
    object.sizeBytes < 1 ||
    object.sizeBytes > documentLimit
  )
    throw new ArtifactRegistryError("artifact_invalid");
  const bytes = await read(kind, object);
  if (
    bytes.byteLength !== object.sizeBytes ||
    "sha256:" + createHash("sha256").update(bytes).digest("hex") !==
      object.digest
  )
    throw new ArtifactRegistryError("artifact_invalid");
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}
