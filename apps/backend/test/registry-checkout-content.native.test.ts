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
import {
  createRegistryCheckoutContent,
  RegistryContent,
} from "../src/bootstrap/providers/runtime/registry-checkout-content.js";
import { createDockerSystemArchiveLineagePort } from "../src/bootstrap/providers/runtime/docker-system-archive-serving.js";
import type { CheckoutRegistryTargets } from "../src/bootstrap/providers/runtime/checkout-registry-targets.js";
import type { NativeArchiveSelection } from "../src/bootstrap/providers/runtime/device-native-archive-source.js";
import type { StoredDiskVersion } from "@hitchlet/resources/checkout-storage";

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
    this.manifests.set(m.descriptor.digest, m);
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
  format: "raw-disk" | "vhdx" = "raw-disk",
  memberName = "disk.img",
) {
  const data = repo.add(bytes),
    config = repo.add(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          format,
          parents,
          members: [
            {
              name: memberName,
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
  await db.run(
    "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
    [id(), Date.now()],
  );
  const repositories = {
    artifact: new Repository(),
    delta: new Repository(),
    snapshot: new Repository(),
  };
  const secondary = {
    artifact: new Repository(),
    delta: new Repository(),
    snapshot: new Repository(),
  };
  const seen: string[] = [],
    sites: string[] = [],
    lanes: string[] = [];
  let primaryStatus = 0,
    secondaryStatus = 0,
    blocked = false;
  const server = createServer((req, res) => {
    const match =
      /^\/v2\/hitchlet-private\/(secondary\/)?(artifact|delta|snapshot)\/(manifests|blobs)\/([^/?]+)$/.exec(
        req.url ?? "",
      );
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const other = !!match[1];
    const source = match[2] as Source,
      kind = match[3],
      key = decodeURIComponent(match[4]!),
      repo = (other ? secondary : repositories)[source];
    sites.push((other ? "secondary" : "primary") + ":" + req.method);
    const failure = other ? secondaryStatus : primaryStatus;
    if (failure) {
      res.writeHead(failure);
      res.end();
      return;
    }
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
      alternate = "alternate-target",
      owner = id(),
      foreign = id();
    const resolve = async (target: string, source: Source) => {
      expect([location, alternate]).toContain(target);
      return new DistributionRepository(
        `http://127.0.0.1:${addr.port}`,
        "hitchlet-private/" +
          (target === alternate ? "secondary/" : "") +
          source,
      );
    };
    const storage = new SQLiteCheckoutStorage(
      db,
      createRegistryCheckoutContent(db, resolve, async (targets) => {
        const key = targets.join(",");
        lanes.push("acquire:" + key);
        if (blocked) throw Error("fixture_registry_delete_uncertain");
        return () => lanes.push("release:" + key);
      }),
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
      multi = false,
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
          replicaId: multi ? "00000000-0000-4000-8000-000000000001" : id(),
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
      if (multi) {
        for (const k of ["artifact", "delta", "snapshot"] as const) {
          for (const [d, b] of repositories[k].blobs)
            secondary[k].blobs.set(d, Buffer.from(b));
          for (const [d, m] of repositories[k].manifests)
            secondary[k].manifests.set(d, {
              ...m,
              bytes: Buffer.from(m.bytes),
            });
        }
        const operation = await storage.archiveAdditionalReplica(
          owner,
          resource,
          id(),
        );
        const other = {
          ...target,
          replicaId: "00000000-0000-4000-8000-000000000002",
          locationRef: alternate,
        };
        await storage.bindArchivePlan(owner, operation.id, [other]);
        const closure = await verifyReplicaClosure(
          root,
          (s) => resolve(alternate, s),
          planned,
        );
        await storage.completeArchive(owner, operation.id, [
          {
            ...other,
            proof: {
              operationId: operation.id,
              replicaId: other.replicaId,
              root,
              objects: [...closure],
              verifiedAtMs: Date.now(),
            },
          },
        ]);
      }
      // Simulate only Registry remaining, without pretending a native host was actually provisioned.
      await db.run(
        "DELETE FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND kind='local'",
        [owner, disk.replicaId],
      );
      return resource;
    }
    const resource = await retain(
      child.root,
      parent.root.digest,
      128,
      [parent.root],
      true,
    );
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
    expect(nativeExport.metadata.representation).toBe("native-closure");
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
    // Two independently completed owner replica proofs; failover is pre-header only.
    sites.length = lanes.length = 0;
    primaryStatus = 503;
    const alternateExport = await storage.export(owner, resource);
    expect(alternateExport.metadata.representation).toBe("native-closure");
    expect(
      (await tar(alternateExport.body)).get(
        "delta-" + child.data.digest.slice(7) + ".blob",
      ),
    ).toEqual(childBytes);
    expect(
      sites.some((s) => s.startsWith("primary:")) &&
        sites.some((s) => s.startsWith("secondary:")),
    ).toBe(true);
    expect(lanes).toEqual([
      "acquire:" + location,
      "release:" + location,
      "acquire:" + alternate,
      "release:" + alternate,
    ]);
    expect(sites.every((s) => s.endsWith(":GET") || s.endsWith(":HEAD"))).toBe(
      true,
    );
    for (const status of [403, 404, 400, 500]) {
      sites.length = lanes.length = 0;
      primaryStatus = status;
      await expect(storage.export(owner, resource)).rejects.toMatchObject({
        code: "storage_unavailable",
      });
      expect(sites.some((s) => s.startsWith("secondary:"))).toBe(false);
    }
    sites.length = 0;
    primaryStatus = secondaryStatus = 503;
    await expect(storage.export(owner, resource)).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    expect(sites.some((s) => s.startsWith("secondary:"))).toBe(true);
    sites.length = 0;
    primaryStatus = secondaryStatus = 0;
    blocked = true;
    await expect(storage.export(owner, resource)).rejects.toThrow(
      "fixture_registry_delete_uncertain",
    );
    expect(sites).toEqual([]);
    blocked = false;
    // Once metadata is returned no alternate body may be substituted or spliced.
    sites.length = 0;
    const partial = await storage.export(owner, resource);
    primaryStatus = 503;
    await expect(new Response(partial.body).arrayBuffer()).rejects.toBeTruthy();
    expect(sites.some((s) => s.startsWith("secondary:"))).toBe(false);
    primaryStatus = 0;
    // Known primary content corruption during verification cannot select the alternate.
    sites.length = 0;
    const primaryConfig = repositories.delta.blobs.get(child.config.digest)!;
    repositories.delta.blobs.set(
      child.config.digest,
      Buffer.alloc(primaryConfig.length, 1),
    );
    await expect(storage.export(owner, resource)).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    expect(sites.some((s) => s.startsWith("secondary:"))).toBe(false);
    repositories.delta.blobs.set(child.config.digest, primaryConfig);
    // Exact internal VHDX format can carry host paths in its bytes as well as
    // native GUID names in the immutable config. Consumer export must not return
    // that private closure under a misleading portable representation.
    const privateName = "layer-0001-" + id().replaceAll("-", "") + ".vhdx";
    const nativeVhdx = await native(
      repositories.delta,
      "delta",
      Buffer.from("absolute_win32_path=E:\\PrivateHost\\base.vhdx", "utf16le"),
      [],
      "vhdx",
      privateName,
    );
    const vhdxResource = await retain(
      nativeVhdx.root,
      nativeVhdx.root.digest,
      4096,
    );
    sites.length = seen.length = 0;
    await expect(storage.export(owner, vhdxResource)).rejects.toMatchObject({
      code: "storage_content_unsupported",
      message: "checkout_vhdx_portable_export_unsupported",
    });
    expect(seen.some((s) => s.includes(":GET:" + nativeVhdx.data.digest))).toBe(
      false,
    );
    await expect(storage.export(foreign, vhdxResource)).rejects.toMatchObject({
      code: "not_found",
    });
    // Internal restore path still verifies the exact original closure with its
    // native layout untouched; SQLite owner and archive plan remain authority.
    const vh = await storage.getCheckout(owner, vhdxResource.checkoutId);
    const versionRow = await db.get<{
      view_json: string;
      platform_json: string;
      digests_json: string;
      charged_bytes: bigint;
    }>(
      "SELECT view_json,platform_json,digests_json,charged_bytes FROM checkout_storage_versions WHERE owner_id=? AND id=?",
      [owner, vh.systemVersionId],
    );
    const privateVersion = {
      view: JSON.parse(versionRow!.view_json),
      platform: JSON.parse(versionRow!.platform_json),
      digests: JSON.parse(versionRow!.digests_json),
      chargedBytes: Number(versionRow!.charged_bytes),
    } as StoredDiskVersion;
    const replicas = await db.all<{
      id: string;
      version_id: string;
      kind: "registry";
      location_ref: string;
      evidence_json: string;
    }>(
      "SELECT id,version_id,kind,location_ref,evidence_json FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND kind='registry'",
      [owner, vh.systemVersionId],
    );
    const verifiedPrivate = await new RegistryContent(db, resolve).verify(
      owner,
      {
        slot: "system",
        versionId: vh.systemVersionId,
        sources: [{ version: privateVersion, replicas }],
      },
    );
    expect(verifiedPrivate.containsVhdx).toBe(true);
    expect(verifiedPrivate.root).toEqual(nativeVhdx.root);
    expect(
      repositories.delta.blobs.get(nativeVhdx.config.digest)?.toString(),
    ).toContain(privateName);
    const nested = await native(
      repositories.delta,
      "delta",
      Buffer.from("safe-looking descendant"),
      [nativeVhdx.root],
    );
    const nestedResource = await retain(
      nested.root,
      nativeVhdx.root.digest,
      4096,
      [nativeVhdx.root],
    );
    await expect(storage.export(owner, nestedResource)).rejects.toMatchObject({
      code: "storage_content_unsupported",
    });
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
    expect(raw.metadata.representation).toBe("raw-disks");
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
    // A normalized Docker saved system is a self-contained derived root; original accepted OCI
    // manifest and image config are independently verified at the artifact source.
    const aRepo = repositories.artifact,
      dRepo = repositories.delta;
    const baseLayer = aRepo.add(Buffer.from("original compressed base"));
    const normalizedLayer = dRepo.add(Buffer.from("normalized base"));
    const changedLayer = dRepo.add(Buffer.from("new changes"));
    const baseDiff = contentDescriptor(
      "application/octet-stream",
      Buffer.from("base uncompressed"),
    ).digest;
    const newDiff = contentDescriptor(
      "application/octet-stream",
      Buffer.from("new uncompressed"),
    ).digest;
    const imageConfig = (ids: string[]) =>
      Buffer.from(
        JSON.stringify({
          os: "linux",
          architecture: "amd64",
          rootfs: { type: "layers", diff_ids: ids },
        }),
      );
    const baseConfig = aRepo.add(imageConfig([baseDiff]));
    const savedConfig = dRepo.add(imageConfig([baseDiff, newDiff]));
    const originalManifest = encodeManifest({
      schemaVersion: 2,
      mediaType: ociType,
      config: baseConfig,
      layers: [baseLayer],
    });
    await aRepo.pin(originalManifest);
    const savedManifest = encodeManifest({
      schemaVersion: 2,
      mediaType: ociType,
      config: savedConfig,
      layers: [normalizedLayer, changedLayer],
    });
    await dRepo.pin(savedManifest);
    const imageId = id(),
      imageVersionId = id(),
      artifactId = id();
    await db.run("INSERT INTO images(id,name,created_at_ms) VALUES(?,?,?)", [
      imageId,
      "normalized-fixture",
      1,
    ]);
    await db.run(
      "INSERT INTO image_versions(id,image_id,version,status,manifest_json,created_at_ms) VALUES(?,?,?,'published','{}',?)",
      [imageVersionId, imageId, "v", 1],
    );
    await db.run(
      "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) VALUES(?,?,'docker','container','amd64','linux',?,?,0,0,0,'{}',1)",
      [
        artifactId,
        imageVersionId,
        "127.0.0.1:" +
          addr.port +
          "/hitchlet-private/artifact@" +
          originalManifest.descriptor.digest,
        originalManifest.descriptor.digest,
      ],
    );
    const initial = storage.prepareNew(owner, id(), {
      imageVersionId,
      platform: { kind: "container", os: "linux", architecture: "amd64" },
      digests: [originalManifest.descriptor.digest],
      workspaceSeeds: [],
    });
    await db.batchTransaction(initial.statements);
    const saveId = id(),
      fence = {
        operationId: saveId,
        ticketId: id(),
        leaseId: id(),
        allocationId: id(),
        generation: 1,
        controlVersion: 2,
      };
    const capture = await storage.prepareSave(
      owner,
      initial.disks,
      { mode: "checkout" },
      fence,
      false,
      0,
    );
    await db.batchTransaction(capture.plan ? capture.statements : []);
    const stopPointId = id(),
      savedDisk = {
        ...capture.plan.targets[0]!,
        stopPointId,
        logicalBytes: 100,
        evidenceId: id(),
      };
    const authority = {
      backendKind: "docker" as const,
      nodeId: id(),
      nativeRuntimeNamespaceId: id(),
      identity: {
        installationId: id(),
        runtimeIdentityId: id(),
        connectionRevisionId: id(),
        allocationId: fence.allocationId,
        generation: 1,
        operationId: id(),
        controlVersion: 2,
        purpose: "tenant" as const,
      },
      saveFence: fence,
    };
    const saved = await storage.completeSave(
      owner,
      saveId,
      { fence, stopPointId, disks: [savedDisk] },
      [
        {
          replicaId: savedDisk.replicaId,
          evidenceId: savedDisk.evidenceId,
          locationRef: "docker-image:" + savedConfig.digest,
          runtimeIdentityId: authority.identity.runtimeIdentityId,
          nodeId: authority.nodeId,
          roots: [],
          releaseAuthority: authority,
        },
      ],
    );
    if (saved.kind !== "checkout") throw Error("fixture_save");
    const memberDescriptors = [
      savedManifest.descriptor,
      savedConfig,
      normalizedLayer,
      changedLayer,
    ];
    const layout = dRepo.add(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          format: "oci",
          ociManifest: savedManifest.descriptor.digest,
          parentVersionIds: [initial.disks.systemVersionId],
          members: memberDescriptors.map((d, i) => ({
            name: "member-" + i,
            offset: 0,
            fileSizeBytes: d.size,
            object: ref("delta", d),
          })),
        }),
      ),
      nativeType,
    );
    const wrapper = encodeManifest({
      schemaVersion: 2,
      mediaType: ociType,
      artifactType: nativeType,
      config: layout,
      layers: [savedConfig, normalizedLayer, changedLayer],
    });
    await dRepo.pin(wrapper);
    const derivedRoot = ref("delta", wrapper.descriptor),
      objects = await verifyReplicaClosure(derivedRoot, (s) =>
        resolve(location, s),
      );
    const savedResource = {
      kind: "checkout" as const,
      checkoutId: saved.checkoutId,
    };
    const archive = await storage.archive(owner, savedResource, id()),
      targetReplicaId = id();
    const nativeSelection: NativeArchiveSelection = {
      operationId: archive.id,
      sourceRef: savedDisk.replicaId,
      replica: {
        ownerId: owner,
        versionId: saved.system.versionId,
        replicaId: savedDisk.replicaId,
        stopPointId,
        evidenceId: savedDisk.evidenceId,
        source: "delta",
      },
      dockerImage: {
        engineId: id(),
        imageId: savedConfig.digest,
        imageBytes: 100,
        parentVersionIds: [initial.disks.systemVersionId],
        releaseAuthority: authority,
      },
    };
    const target = {
      versionId: saved.system.versionId,
      replicaId: targetReplicaId,
      locationRef: location,
      sourceRef: savedDisk.replicaId,
      root: derivedRoot,
      objects: [...objects],
    };
    const stored = await db.get<{
      view_json: string;
      platform_json: string;
      digests_json: string;
      charged_bytes: bigint;
    }>(
      "SELECT view_json,platform_json,digests_json,charged_bytes FROM checkout_storage_versions WHERE owner_id=? AND id=?",
      [owner, saved.system.versionId],
    );
    const version = {
      view: JSON.parse(stored!.view_json),
      platform: JSON.parse(stored!.platform_json),
      digests: JSON.parse(stored!.digests_json),
      chargedBytes: Number(stored!.charged_bytes),
    } as StoredDiskVersion;
    const configured = {
      repository: resolve,
    } as unknown as CheckoutRegistryTargets;
    const lineage = createDockerSystemArchiveLineagePort(
      db,
      configured,
      undefined,
    );
    await lineage.prepare({
      ownerId: owner,
      operationId: archive.id,
      version,
      targetRef: location,
      targetReplicaId,
      selection: nativeSelection,
      plan: {
        operationId: archive.id,
        sourceRef: savedDisk.replicaId,
        manifest: derivedRoot,
        objects: [...objects],
        manifests: [
          { object: derivedRoot, mediaType: ociType },
          {
            object: ref("delta", savedManifest.descriptor),
            mediaType: ociType,
          },
        ],
      },
    });
    await storage.bindArchiveQueue(owner, archive.id, [target]);
    const work = await storage.claimArchiveQueue(Date.now(), 60_000);
    if (!work) throw Error("fixture_claim");
    const archiveProof = {
      operationId: archive.id,
      replicaId: targetReplicaId,
      root: derivedRoot,
      objects: [...objects],
      verifiedAtMs: Date.now(),
    };
    await lineage.verify({
      ownerId: owner,
      operationId: archive.id,
      versionId: saved.system.versionId,
      targetReplicaId,
      targetRef: location,
      archive: archiveProof,
    });
    await storage.completeArchiveQueue(work, archiveProof, Date.now());
    // Durable SQLite JSON can canonicalize object key order independently of
    // the verified native receipt; immutable closure identity is semantic.
    const reordered = {
      ...archiveProof,
      objects: archiveProof.objects.map((o) => ({
        digest: o.digest,
        sizeBytes: o.sizeBytes,
        source: o.source,
      })),
    };
    await db.run(
      "UPDATE checkout_storage_replicas SET evidence_json=? WHERE owner_id=? AND id=? AND kind='registry'",
      [JSON.stringify(reordered), owner, targetReplicaId],
    );
    const dockerExport = await storage.export(owner, savedResource);
    const dockerContents = await tar(dockerExport.body),
      dockerCatalog = JSON.parse(
        dockerContents.get("hitchlet-storage.json")!.toString(),
      );
    expect(dockerCatalog.slots[0].root).toEqual(derivedRoot);
    expect(
      dockerContents.has("delta-" + savedConfig.digest.slice(7) + ".blob"),
    ).toBe(true);
    expect(
      dockerContents.has("artifact-" + baseConfig.digest.slice(7) + ".blob"),
    ).toBe(false);
    const originalConfigBytes = aRepo.blobs.get(baseConfig.digest)!;
    aRepo.blobs.set(
      baseConfig.digest,
      Buffer.alloc(originalConfigBytes.length, 1),
    );
    await expect(storage.export(owner, savedResource)).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    aRepo.blobs.set(baseConfig.digest, originalConfigBytes);
    expect(seen.some((s) => s.startsWith("artifact:blobs:GET:"))).toBe(true);
    expect(seen.some((s) => s.startsWith("delta:blobs:GET:"))).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
