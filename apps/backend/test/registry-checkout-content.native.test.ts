import { randomUUID as id } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import {
  bytesBody,
  collectBytes,
  contentDescriptor,
  DistributionRepository,
  encodeManifest,
  registryPinTag,
  sealDisk,
  verifyReplicaClosure,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "@hitchlet/oci-client";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteCheckoutStorage } from "@hitchlet/sqlite/checkout-storage";
import { CheckoutTarReader } from "../src/bootstrap/providers/runtime/checkout-content-tar.js";
import { createRegistryCheckoutContent } from "../src/bootstrap/providers/runtime/registry-checkout-content.js";

type Source = RegistryObjectRef["source"];
const nativeType = "application/vnd.hitchlet.native-replica.v1+json",
  ociType = "application/vnd.oci.image.manifest.v1+json";
const ref = (source: Source, d: OciDescriptor): RegistryObjectRef => ({
  source,
  digest: d.digest,
  sizeBytes: d.size,
});
class Repository implements OciContentRepository {
  blobs = new Map<string, Buffer>();
  manifests = new Map<string, OciManifest>();
  async manifest(reference: string) {
    const m = this.manifests.get(reference);
    if (!m) throw Error("fixture_manifest_missing");
    return m;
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
  add(bytes: Buffer, mediaType = "application/octet-stream") {
    const d = contentDescriptor(mediaType, bytes);
    this.blobs.set(d.digest, bytes);
    return d;
  }
}
async function native(
  repo: Repository,
  source: Source,
  bytes: Buffer,
  parents: readonly RegistryObjectRef[] = [],
) {
  const data = repo.add(bytes),
    config = repo.add(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          format: "vhdx",
          parents,
          members: [
            {
              name: "disk.vhdx",
              offset: 0,
              fileSizeBytes: bytes.length,
              object: ref(source, data),
            },
          ],
        }),
      ),
      nativeType,
    );
  const root = encodeManifest({
    schemaVersion: 2,
    mediaType: ociType,
    artifactType: nativeType,
    config,
    layers: [data],
  });
  await repo.pin(root);
  return { root: ref(source, root.descriptor), data, config };
}
async function tar(stream: ReadableStream<Uint8Array>) {
  const out = new Map<string, Buffer>();
  for await (const entry of new CheckoutTarReader(stream).entries()) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of entry.data()) chunks.push(chunk);
    out.set(entry.name, Buffer.concat(chunks));
  }
  return out;
}
it("real SQLite completed Registry-only replica exports verified native closure and raw disk ranges over loopback Distribution HTTP", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-registry-content-")),
    db = await openStorage(directory);
  const repositories = {
    artifact: new Repository(),
    delta: new Repository(),
    snapshot: new Repository(),
  };
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const match =
      /^\/v2\/hitchlet-private\/(artifact|delta|snapshot)\/(manifests|blobs)\/([^/?]+)$/.exec(
        req.url ?? "",
      );
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const source = match[1] as Source,
      kind = match[2],
      key = decodeURIComponent(match[3]!),
      repo = repositories[source];
    seen.push(source + ":" + kind + ":" + req.method + ":" + key);
    if (kind === "manifests") {
      const m = repo.manifests.get(key);
      if (!m) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": m.descriptor.mediaType,
        "docker-content-digest": m.descriptor.digest,
        "content-length": m.bytes.length,
      });
      res.end(m.bytes);
      return;
    }
    const body = repo.blobs.get(key);
    if (!body) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "docker-content-digest": key,
      "content-length": body.length,
      "content-type": "application/octet-stream",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("fixture_server");
    const location = "approved-target",
      owner = id(),
      foreign = id();
    const resolve = async (target: string, source: Source) => {
      expect(target).toBe(location);
      return new DistributionRepository(
        `http://127.0.0.1:${addr.port}`,
        "hitchlet-private/" + source,
      );
    };
    const storage = new SQLiteCheckoutStorage(
      db,
      createRegistryCheckoutContent(db, resolve),
    );
    const parent = await native(
      repositories.artifact,
      "artifact",
      Buffer.from("sealed-parent-native"),
    );
    const childBytes = Buffer.from("native-delta-actual-bytes"),
      child = await native(repositories.delta, "delta", childBytes, [
        parent.root,
      ]);
    async function retain(
      root: RegistryObjectRef,
      initialDigest: string,
      logicalBytes: number,
      planned: readonly RegistryObjectRef[] = [],
    ) {
      const initial = storage.prepareNew(owner, id(), {
        imageVersionId: id(),
        platform: { kind: "vm", os: "windows", architecture: "amd64" },
        digests: [initialDigest],
        workspaceSeeds: [],
      });
      await db.batchTransaction(initial.statements);
      const op = id(),
        fence = {
          operationId: op,
          ticketId: id(),
          leaseId: id(),
          allocationId: id(),
          generation: 1,
          controlVersion: 2,
        };
      const prepared = await storage.prepareSave(
        owner,
        initial.disks,
        { mode: "checkout" },
        fence,
        false,
        0,
      );
      await db.batchTransaction(prepared.statements);
      const stopPointId = id(),
        disk = {
          ...prepared.plan.targets[0]!,
          stopPointId,
          logicalBytes,
          evidenceId: id(),
        };
      const saved = await storage.completeSave(
        owner,
        op,
        { fence, stopPointId, disks: [disk] },
        [
          {
            replicaId: disk.replicaId,
            evidenceId: disk.evidenceId,
            locationRef: "fixture-native/" + disk.replicaId,
            runtimeIdentityId: id(),
            nodeId: id(),
            roots: [],
          },
        ],
      );
      if (saved.kind !== "checkout") throw Error("fixture_save");
      const resource = {
        kind: "checkout" as const,
        checkoutId: saved.checkoutId,
      };
      const archive = await storage.archive(owner, resource, id()),
        target = {
          versionId: saved.system.versionId,
          replicaId: id(),
          locationRef: location,
          root,
        };
      await storage.bindArchivePlan(owner, archive.id, [target]);
      const objects = await verifyReplicaClosure(
        root,
        (s) => resolve(location, s),
        planned,
      );
      const proof = {
        operationId: archive.id,
        replicaId: target.replicaId,
        root,
        objects: [...objects],
        verifiedAtMs: Date.now(),
      };
      await storage.completeArchive(owner, archive.id, [{ ...target, proof }]);
      // Simulate only Registry remaining, without pretending a native host was actually provisioned.
      await db.run(
        "DELETE FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND kind='local'",
        [owner, disk.replicaId],
      );
      return resource;
    }
    const resource = await retain(child.root, parent.root.digest, 128, [
      parent.root,
    ]);
    await expect(storage.export(foreign, resource)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      storage.read(owner, {
        kind: "directory",
        resource,
        slot: { kind: "system" },
      }),
    ).rejects.toMatchObject({ code: "storage_content_unsupported" });
    const nativeExport = await storage.export(owner, resource);
    expect(nativeExport.metadata.fileName).toContain("retained-native.tar");
    expect(nativeExport.metadata.acceptRanges).toBe(false);
    const contents = await tar(nativeExport.body),
      catalog = JSON.parse(contents.get("hitchlet-storage.json")!.toString());
    expect(catalog.representation).toBe("hitchlet-retained-native-closure");
    expect(catalog.slots[0].root).toEqual(child.root);
    expect(
      contents.get("delta-" + child.data.digest.slice(7) + ".blob"),
    ).toEqual(childBytes);
    expect(
      contents
        .get("artifact-" + parent.data.digest.slice(7) + ".blob")
        ?.toString(),
    ).toBe("sealed-parent-native");
    await expect(
      storage.export(owner, resource, { range: { start: 0, endInclusive: 1 } }),
    ).rejects.toMatchObject({ code: "storage_range_unsupported" });
    repositories.delta.blobs.set(
      child.data.digest,
      Buffer.alloc(childBytes.length, 1),
    );
    const bad = await storage.export(owner, resource);
    await expect(new Response(bad.body).arrayBuffer()).rejects.toBeTruthy();
    repositories.delta.blobs.set(child.data.digest, childBytes);
    // Exact chunk geometry with real sealed snapshot over HTTP; export tar ranges stay verifiable.
    const rawBytes = Buffer.from("raw-disk-retained-12345");
    const rawDescriptor = await sealDisk(
      repositories.snapshot,
      {
        logicalBytes: rawBytes.length,
        read: async (offset, length) =>
          rawBytes.subarray(offset, offset + length),
      },
      { kind: "snapshot" },
    );
    const rawRoot = ref("snapshot", rawDescriptor),
      rawResource = await retain(rawRoot, rawRoot.digest, rawBytes.length);
    const raw = await storage.export(owner, rawResource);
    expect(raw.metadata.acceptRanges).toBe(true);
    const rawTar = Buffer.from(await new Response(raw.body).arrayBuffer());
    const ranged = await storage.export(owner, rawResource, {
      range: { start: 512, endInclusive: 518 },
    });
    expect(ranged.metadata.contentRange).toEqual({
      start: 512,
      endInclusive: 518,
      totalBytes: rawTar.length,
    });
    expect(Buffer.from(await new Response(ranged.body).arrayBuffer())).toEqual(
      rawTar.subarray(512, 519),
    );
    expect((await tar(bytesBody(rawTar))).get("system.raw")).toEqual(rawBytes);
    expect(seen.some((s) => s.startsWith("artifact:blobs:GET:"))).toBe(true);
    expect(seen.some((s) => s.startsWith("delta:blobs:GET:"))).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
