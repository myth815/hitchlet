import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  ArtifactRegistryError,
  bytesBody,
  collectBytes,
  contentDescriptor,
  encodeManifest,
  registryPinTag,
  verifyReplicaClosure,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "@hitchlet/oci-client";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import type { CheckoutRegistryTargets } from "../src/bootstrap/providers/runtime/checkout-registry-targets.js";
import { copyArchiveAncestor } from "../src/bootstrap/providers/runtime/checkout-archive-serving.js";
type Source = RegistryObjectRef["source"];
class Repo implements OciContentRepository {
  blobs = new Map<string, Buffer>();
  manifests = new Map<string, OciManifest>();
  async manifest(pin: string) {
    const value = this.manifests.get(pin);
    if (!value) throw new ArtifactRegistryError("artifact_missing");
    return value;
  }
  async hasBlob(d: OciDescriptor) {
    return this.blobs.get(d.digest)?.length === d.size;
  }
  openBlob(d: OciDescriptor) {
    return bytesBody(this.blobs.get(d.digest)!);
  }
  async putBlob(d: OciDescriptor, read: () => ReadableStream<Uint8Array>) {
    this.blobs.set(d.digest, await collectBytes(read(), d.size));
  }
  async pin(m: OciManifest) {
    this.manifests.set(registryPinTag(m.descriptor.digest), m);
  }
  add(bytes: Buffer, type = "application/octet-stream") {
    const d = contentDescriptor(type, bytes);
    this.blobs.set(d.digest, bytes);
    return d;
  }
}
const ref = (source: Source, d: OciDescriptor): RegistryObjectRef => ({
  source,
  digest: d.digest,
  sizeBytes: d.size,
});
async function native(
  r: Repo,
  source: Source,
  data: Buffer,
  parents: RegistryObjectRef[] = [],
) {
  const mt = "application/vnd.hitchlet.native-replica.v1+json",
    layer = r.add(data),
    config = r.add(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          format: "filesystem",
          parents,
          members: [
            {
              name: "data",
              offset: 0,
              fileSizeBytes: data.length,
              object: ref(source, layer),
            },
          ],
        }),
      ),
      mt,
    );
  const manifest = encodeManifest({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    artifactType: mt,
    config,
    layers: [layer],
  });
  await r.pin(manifest);
  return { root: ref(source, manifest.descriptor), layer };
}
it("copies entire separately scoped Registry ancestor closure and rejects missing source before publication", async () => {
  const from = {
      artifact: new Repo(),
      delta: new Repo(),
      snapshot: new Repo(),
    },
    to = { artifact: new Repo(), delta: new Repo(), snapshot: new Repo() };
  const targets = {
    repository: async (target: string, source: Source) =>
      target === "from" ? from[source] : to[source],
  } as CheckoutRegistryTargets;
  const base = await native(from.artifact, "artifact", Buffer.from("base"));
  const mid = await native(from.delta, "delta", Buffer.from("middle"), [
    base.root,
  ]);
  const top = await native(from.delta, "delta", Buffer.from("top"), [mid.root]);
  const objects = [
    ...(await verifyReplicaClosure(top.root, (source) =>
      targets.repository("from", source),
    )),
  ];
  const prior = {
    operationId: randomUUID(),
    replicaId: randomUUID(),
    root: top.root,
    objects,
    verifiedAtMs: 1,
  };
  from.artifact.blobs.delete(base.layer.digest);
  await expect(
    copyArchiveAncestor(
      targets,
      new AbortController().signal,
      randomUUID(),
      prior,
      "from",
      "to",
    ),
  ).rejects.toThrow();
  expect(to.delta.manifests.size + to.artifact.manifests.size).toBe(0);
  from.artifact.blobs.set(base.layer.digest, Buffer.from("base"));
  const proof = await copyArchiveAncestor(
    targets,
    new AbortController().signal,
    randomUUID(),
    prior,
    "from",
    "to",
  );
  expect(proof.objects).toEqual(prior.objects);
  expect(to.artifact.manifests.size).toBe(1);
  expect(to.delta.manifests.size).toBe(2);
  expect(to.snapshot.manifests.size).toBe(0);
});
