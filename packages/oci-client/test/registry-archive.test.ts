import { expect, test } from "vitest";
import {
  ArtifactRegistryError,
  bytesBody,
  closureRoot,
  collectBytes,
  copyClosure,
  diskChunkBytes,
  exportDisks,
  openDisk,
  registryPinTag,
  sealDisk,
  verifyBlobStream,
  verifyClosure,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "../src/index.js";

class Repository implements OciContentRepository {
  public readonly documents = new Map<string, OciManifest>();
  public readonly blobs = new Map<string, Buffer>();
  public readonly pins: string[] = [];
  public readonly reads: string[] = [];
  public failPin: string | undefined;

  public async manifest(reference: string): Promise<OciManifest> {
    const manifest = this.documents.get(reference);
    if (!manifest) {
      throw new ArtifactRegistryError("artifact_missing");
    }
    return manifest;
  }

  public async hasBlob(descriptor: OciDescriptor): Promise<boolean> {
    return this.blobs.get(descriptor.digest)?.length === descriptor.size;
  }

  public openBlob(descriptor: OciDescriptor): ReadableStream<Uint8Array> {
    const bytes = this.blobs.get(descriptor.digest);
    if (!bytes) {
      throw new ArtifactRegistryError("artifact_missing");
    }
    this.reads.push(descriptor.digest);
    return bytesBody(bytes);
  }

  public async putBlob(
    descriptor: OciDescriptor,
    open: () => ReadableStream<Uint8Array>,
  ): Promise<void> {
    if (!(await this.hasBlob(descriptor))) {
      this.blobs.set(
        descriptor.digest,
        await collectBytes(
          verifyBlobStream(descriptor, open()),
          descriptor.size,
        ),
      );
    }
  }

  public async pin(manifest: OciManifest): Promise<void> {
    const { digest } = manifest.descriptor;
    if (digest === this.failPin) {
      throw new ArtifactRegistryError("registry_unavailable");
    }
    this.documents.set(digest, manifest);
    this.documents.set(registryPinTag(digest), manifest);
    this.pins.push(digest);
  }
}

test("overlays only changed chunks and restores a verified range across a boundary", async () => {
  const repo = new Repository();
  const logicalBytes = diskChunkBytes + 2;
  const base = await sealDisk(
    repo,
    {
      logicalBytes,
      read: async (offset, size) => Buffer.alloc(size, offset ? 8 : 5),
    },
    { kind: "snapshot" },
  );
  const dirtyReads: number[] = [];
  const delta = await sealDisk(
    repo,
    {
      logicalBytes,
      read: async (offset, size) => {
        dirtyReads.push(offset);
        return Buffer.alloc(size);
      },
    },
    { kind: "delta", parent: base, changedChunks: [1] },
  );

  expect(dirtyReads).toEqual([diskChunkBytes]);
  expect(repo.pins.at(-1)).toBe(delta.digest);
  const manifest = await repo.manifest(registryPinTag(delta.digest));
  expect(closureRoot(manifest).source).toBe("delta");
  expect(
    (await verifyClosure(repo, manifest)).map(
      (entry) => entry.descriptor.digest,
    ),
  ).toContain(base.digest);
  expect(repo.reads).toEqual([]);

  const disk = await openDisk(repo, delta);
  const bytes: number[] = [];
  for await (const piece of disk.read(diskChunkBytes - 1, logicalBytes)) {
    bytes.push(...piece);
  }
  expect(bytes).toEqual([5, 0, 0]);
  expect(repo.reads).toHaveLength(2);
});

test("pins the complete destination closure root last and retries without recopying blobs", async () => {
  const source = new Repository();
  const root = await sealDisk(
    source,
    { logicalBytes: 4, read: async () => Buffer.from("test") },
    { kind: "snapshot" },
  );
  const rootManifest = await source.manifest(root.digest);
  const target = new Repository();
  target.failPin = root.digest;
  await expect(copyClosure(source, target, rootManifest)).rejects.toThrow(
    "registry_unavailable",
  );
  await expect(target.manifest(registryPinTag(root.digest))).rejects.toThrow(
    "artifact_missing",
  );
  expect(source.reads).toHaveLength(2);
  target.failPin = undefined;
  await copyClosure(source, target, rootManifest);
  expect(target.pins.at(-1)).toBe(root.digest);
  expect(source.reads).toHaveLength(2);
  await expect(
    verifyClosure(target, await target.manifest(registryPinTag(root.digest))),
  ).resolves.toHaveLength(2);

  const missing = source.reads.at(-1);
  if (!missing) {
    throw new Error("missing fixture layer");
  }
  target.blobs.delete(missing);
  await expect(verifyClosure(target, rootManifest)).rejects.toThrow(
    "artifact_missing",
  );
});

test("exports a 4 TiB disk's tar header and exact range without walking its payload", async () => {
  const logicalBytes = 4 * 1024 ** 4;
  const reads: [number, number][] = [];
  const exportFile = exportDisks([
    {
      name: "system.raw",
      disk: {
        logicalBytes,
        read: async function* (start = 0, end = logicalBytes) {
          reads.push([start, end]);
          yield Buffer.from([42]);
        },
      },
    },
  ]);
  const header: Uint8Array[] = [];
  for await (const piece of exportFile.read(0, 1536)) {
    header.push(piece);
  }
  expect(Buffer.concat(header).toString()).toContain("size=" + logicalBytes);
  expect(exportFile.sizeBytes).toBe(1536 + logicalBytes + 1024);
  expect(reads).toEqual([]);
  const lastPayloadByte = 1536 + logicalBytes - 1;
  for await (const piece of exportFile.read(
    lastPayloadByte,
    lastPayloadByte + 1,
  )) {
    expect([...piece]).toEqual([42]);
  }
  expect(reads).toEqual([[logicalBytes - 1, logicalBytes]]);
});
