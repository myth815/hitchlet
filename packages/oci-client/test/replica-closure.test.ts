import { expect, test } from "vitest";
import {
  ArtifactRegistryError,
  bytesBody,
  contentDescriptor,
  encodeManifest,
  registryPinTag,
  verifyReplicaClosure,
  type ReplicaClosureRef,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "../src/index.js";

type Source = ReplicaClosureRef["source"];
class Repository implements OciContentRepository {
  readonly manifests = new Map<string, OciManifest>();
  readonly blobs = new Map<string, Buffer>();
  readonly readback: string[] = [];
  async manifest(ref: string) {
    const found = this.manifests.get(ref);
    if (!found) throw new ArtifactRegistryError("artifact_missing");
    return found;
  }
  async hasBlob(desc: OciDescriptor) {
    this.readback.push(desc.digest);
    return this.blobs.get(desc.digest)?.length === desc.size;
  }
  openBlob(desc: OciDescriptor) {
    const bytes = this.blobs.get(desc.digest);
    if (!bytes) throw new ArtifactRegistryError("artifact_missing");
    return bytesBody(bytes);
  }
  async putBlob() {
    throw new Error("readback cannot write");
  }
  async pin(manifest: OciManifest) {
    this.manifests.set(registryPinTag(manifest.descriptor.digest), manifest);
  }
  addBlob(bytes: Buffer, mediaType = "application/octet-stream") {
    const desc = contentDescriptor(mediaType, bytes);
    this.blobs.set(desc.digest, bytes);
    return desc;
  }
}
const ociType = "application/vnd.oci.image.manifest.v1+json",
  nativeType = "application/vnd.hitchlet.native-replica.v1+json";
const ref = (source: Source, desc: OciDescriptor): ReplicaClosureRef => ({
  source,
  digest: desc.digest,
  sizeBytes: desc.size,
});
async function native(
  repo: Repository,
  source: Source,
  layers: OciDescriptor[],
  parents: ReplicaClosureRef[] = [],
  original?: OciManifest,
  format = original ? "oci" : "filesystem",
) {
  const members = [...layers, ...(original ? [original.descriptor] : [])].map(
    (desc, i) => ({
      name: "member-" + i,
      offset: i,
      fileSizeBytes: desc.size + i,
      object: ref(source, desc),
    }),
  );
  const config = repo.addBlob(
    Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        format,
        parents,
        members,
        ...(original ? { ociManifest: original.descriptor.digest } : {}),
      }),
    ),
    nativeType,
  );
  const root = encodeManifest({
    schemaVersion: 2,
    mediaType: ociType,
    artifactType: nativeType,
    config,
    layers,
  });
  await repo.pin(root);
  return { root: ref(source, root.descriptor), config };
}
test("native exact config, member ranges and cross-source parent pins are independently read back", async () => {
  const artifact = new Repository(),
    delta = new Repository(),
    snapshot = new Repository();
  const repos = { artifact, delta, snapshot };
  const parentLayer = artifact.addBlob(Buffer.from("immutable-parent"));
  const parent = await native(artifact, "artifact", [parentLayer]);
  const deltaLayer = delta.addBlob(Buffer.from("dirty-region"));
  const child = await native(delta, "delta", [deltaLayer], [parent.root]);
  const result = await verifyReplicaClosure(
    child.root,
    async (source) => repos[source],
  );
  expect(result).toEqual(
    expect.arrayContaining([
      parent.root,
      child.root,
      ref("artifact", parent.config),
      ref("artifact", parentLayer),
      ref("delta", child.config),
      ref("delta", deltaLayer),
    ]),
  );
  expect(result).toHaveLength(6);
  expect(snapshot.readback).toHaveLength(0);
  artifact.blobs.delete(parentLayer.digest);
  // A same digest in the wrong category never satisfies the original parent.
  delta.blobs.set(parentLayer.digest, Buffer.from("immutable-parent"));
  await expect(
    verifyReplicaClosure(child.root, async (source) => repos[source]),
  ).rejects.toMatchObject({ reason: "artifact_missing" });
});
test("native OCI original pin and all graph members must exist, not merely uploaded native wrapper blobs", async () => {
  const repo = new Repository(),
    config = repo.addBlob(
      Buffer.from("{}"),
      "application/vnd.oci.image.config.v1+json",
    ),
    layer = repo.addBlob(
      Buffer.from("tar"),
      "application/vnd.oci.image.layer.v1.tar",
    );
  const original = encodeManifest({
    schemaVersion: 2,
    mediaType: ociType,
    config,
    layers: [layer],
  });
  await repo.pin(original);
  const wrapped = await native(repo, "snapshot", [config, layer], [], original);
  const result = await verifyReplicaClosure(wrapped.root, async () => repo);
  expect(result).toEqual(
    expect.arrayContaining([
      ref("snapshot", config),
      ref("snapshot", layer),
      ref("snapshot", original.descriptor),
      wrapped.root,
      ref("snapshot", wrapped.config),
    ]),
  );
  expect(result).toHaveLength(5);
  repo.manifests.delete(registryPinTag(original.descriptor.digest));
  await expect(
    verifyReplicaClosure(wrapped.root, async () => repo),
  ).rejects.toMatchObject({ reason: "artifact_missing" });
});
test("native config content hash fails despite equal length and reported blob present", async () => {
  const repo = new Repository(),
    layer = repo.addBlob(Buffer.from("range")),
    wrapped = await native(repo, "delta", [layer]);
  const config = repo.blobs.get(wrapped.config.digest)!;
  repo.blobs.set(wrapped.config.digest, Buffer.alloc(config.length, 0));
  await expect(
    verifyReplicaClosure(wrapped.root, async () => repo),
  ).rejects.toMatchObject({ reason: "artifact_invalid" });
});

test("actual Docker overlay PAX member and verified blank ancestor use the native emitted format", async () => {
  const artifact = new Repository(),
    delta = new Repository(),
    snapshot = new Repository();
  const repos = { artifact, delta, snapshot };
  const blank = artifact.addBlob(
    Buffer.alloc(1536),
    "application/octet-stream",
  );
  const parent = await native(artifact, "artifact", [blank]);
  const pax = delta.addBlob(Buffer.from("native GNU sparse PAX upper bytes"));
  const child = await native(
    delta,
    "delta",
    [pax],
    [parent.root],
    undefined,
    "docker-overlay-pax",
  );
  const result = await verifyReplicaClosure(
    child.root,
    async (source) => repos[source],
  );
  expect(result).toEqual(
    expect.arrayContaining([
      child.root,
      parent.root,
      ref("artifact", blank),
      ref("delta", pax),
    ]),
  );
  artifact.blobs.delete(blank.digest);
  await expect(
    verifyReplicaClosure(child.root, async (source) => repos[source]),
  ).rejects.toMatchObject({ reason: "artifact_missing" });
});
