import { ArtifactRegistryError } from "./session.js";
import {
  bytesBody,
  checkDescriptor,
  collectBytes,
  contentDescriptor,
  encodeManifest,
  ociIndexType,
  ociManifestType,
  registryPinTag,
  verifyBlobStream,
  type OciContentRepository,
  type OciDescriptor,
  type OciManifest,
} from "./content.js";

export const diskChunkBytes = 16 * 1024 ** 2;
const chunksPerPage = 128;
const snapshotType = "application/vnd.hitchlet.disk.snapshot.v1";
const deltaType = "application/vnd.hitchlet.disk.delta.v1";
const pageType = "application/vnd.hitchlet.disk.page.v1";
const chunkType = "application/vnd.hitchlet.disk.chunk.v1";
const logicalKey = "io.hitchlet.disk.logical-bytes";
const chunkKey = "io.hitchlet.disk.chunk";
const pageKey = "io.hitchlet.disk.page";
const roleKey = "io.hitchlet.disk.role";
const config = Buffer.from("{}");
const configDescriptor = contentDescriptor(
  "application/vnd.oci.empty.v1+json",
  config,
);

export interface DiskCapture {
  readonly logicalBytes: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export type DiskSeal =
  | { readonly kind: "snapshot" }
  | {
      readonly kind: "delta";
      /** A sealed parent held by Storage for the lifetime of the operation. */
      readonly parent: OciDescriptor;
      /** Exact changed chunks from the stopped disk, in ascending order. */
      readonly changedChunks: AsyncIterable<number> | Iterable<number>;
    };

interface DiskRoot {
  readonly kind: DiskSeal["kind"];
  readonly logicalBytes: number;
  readonly parent?: OciDescriptor;
  readonly pages: ReadonlyMap<number, OciDescriptor>;
}

function invalid(): never {
  throw new ArtifactRegistryError("artifact_invalid");
}

function validateLength(length: number): void {
  if (!Number.isSafeInteger(length) || length < 1) {
    invalid();
  }
}

function integer(value: string | undefined): number {
  if (
    !value ||
    !/^(0|[1-9][0-9]*)$/u.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    return invalid();
  }
  return Number(value);
}

function chunkLength(logicalBytes: number, chunk: number): number {
  return Math.min(diskChunkBytes, logicalBytes - chunk * diskChunkBytes);
}

export function diskSource(
  manifest: OciManifest,
): "snapshot" | "delta" | undefined {
  if (manifest.document.artifactType === snapshotType) {
    return "snapshot";
  }
  if (manifest.document.artifactType === deltaType) {
    return "delta";
  }
  return undefined;
}

export function isDiskPage(manifest: OciManifest): boolean {
  return manifest.document.artifactType === pageType;
}

function diskRoot(manifest: OciManifest): DiskRoot {
  const root = manifest.document;
  const kind = diskSource(manifest);
  if (!kind || root.mediaType !== ociIndexType) {
    return invalid();
  }
  const logicalBytes = integer(root.annotations?.[logicalKey]);
  validateLength(logicalBytes);
  const pages = new Map<number, OciDescriptor>();
  const pageCount = Math.ceil(logicalBytes / (diskChunkBytes * chunksPerPage));
  let parent: OciDescriptor | undefined;
  let previousPage = -1;
  for (const child of root.manifests) {
    const role = child.annotations?.[roleKey];
    if (
      role === "parent" &&
      kind === "delta" &&
      !parent &&
      pages.size === 0 &&
      child.mediaType === ociIndexType
    ) {
      parent = child;
      continue;
    }
    if (role !== "page" || child.mediaType !== ociManifestType) {
      return invalid();
    }
    const page = integer(child.annotations?.[pageKey]);
    if (
      page <= previousPage ||
      page >= pageCount ||
      (kind === "snapshot" && page !== previousPage + 1)
    ) {
      return invalid();
    }
    pages.set(page, child);
    previousPage = page;
  }
  if (kind === "delta" ? !parent : pages.size !== pageCount) {
    return invalid();
  }
  return { kind, logicalBytes, pages, ...(parent && { parent }) };
}

function diskPage(
  manifest: OciManifest,
  root: DiskRoot,
  page: number,
): ReadonlyMap<number, OciDescriptor> {
  const document = manifest.document;
  if (
    document.mediaType !== ociManifestType ||
    !isDiskPage(manifest) ||
    integer(document.annotations?.[pageKey]) !== page
  ) {
    return invalid();
  }
  checkDescriptor(configDescriptor, document.config);
  const first = page * chunksPerPage;
  const end = Math.min(
    first + chunksPerPage,
    Math.ceil(root.logicalBytes / diskChunkBytes),
  );
  const chunks = new Map<number, OciDescriptor>();
  let previous = first - 1;
  for (const descriptor of document.layers) {
    const chunk = integer(descriptor.annotations?.[chunkKey]);
    if (
      descriptor.mediaType !== chunkType ||
      chunk <= previous ||
      chunk >= end ||
      descriptor.size !== chunkLength(root.logicalBytes, chunk) ||
      (root.kind === "snapshot" && chunk !== previous + 1)
    ) {
      return invalid();
    }
    chunks.set(chunk, descriptor);
    previous = chunk;
  }
  if (
    root.kind === "snapshot" ? chunks.size !== end - first : chunks.size === 0
  ) {
    return invalid();
  }
  return chunks;
}

/** Validates each portable disk edge using its already checked parent geometry. */
export function diskChildCheck(
  manifest: OciManifest,
): (edge: OciDescriptor, child: OciManifest) => void {
  if (!diskSource(manifest)) {
    return (_edge, child) => {
      if (isDiskPage(child) || diskSource(child)) {
        invalid();
      }
    };
  }
  const root = diskRoot(manifest);
  return (edge, child) => {
    if (edge.annotations?.[roleKey] === "parent") {
      if (diskRoot(child).logicalBytes !== root.logicalBytes) {
        invalid();
      }
    } else {
      diskPage(child, root, integer(edge.annotations?.[pageKey]));
    }
  };
}

function* chunksOf(logicalBytes: number): Iterable<number> {
  const count = Math.ceil(logicalBytes / diskChunkBytes);
  for (let chunk = 0; chunk < count; chunk += 1) {
    yield chunk;
  }
}

/** Seals stopped bytes, with only dirty chunks read when the parent geometry is unchanged. */
export async function sealDisk(
  target: OciContentRepository,
  capture: DiskCapture,
  seal: DiskSeal,
): Promise<OciDescriptor> {
  const { logicalBytes } = capture;
  validateLength(logicalBytes);
  const edges: OciDescriptor[] = [];
  if (seal.kind === "delta") {
    const parent = await target.manifest(registryPinTag(seal.parent.digest));
    checkDescriptor(seal.parent, parent.descriptor);
    if (diskRoot(parent).logicalBytes !== logicalBytes) {
      return invalid();
    }
    edges.push({ ...parent.descriptor, annotations: { [roleKey]: "parent" } });
  }
  await target.putBlob(configDescriptor, () => bytesBody(config));
  let page = -1;
  let previous = -1;
  let chunks: OciDescriptor[] = [];
  const flush = async (): Promise<void> => {
    if (chunks.length === 0) {
      return;
    }
    const manifest = encodeManifest({
      schemaVersion: 2,
      mediaType: ociManifestType,
      artifactType: pageType,
      annotations: { [pageKey]: String(page) },
      config: configDescriptor,
      layers: chunks,
    });
    await target.pin(manifest);
    edges.push({
      ...manifest.descriptor,
      annotations: { [roleKey]: "page", [pageKey]: String(page) },
    });
    chunks = [];
  };
  const count = Math.ceil(logicalBytes / diskChunkBytes);
  const changed =
    seal.kind === "delta" ? seal.changedChunks : chunksOf(logicalBytes);
  for await (const chunk of changed) {
    if (!Number.isSafeInteger(chunk) || chunk <= previous || chunk >= count) {
      return invalid();
    }
    const window = Math.floor(chunk / chunksPerPage);
    if (window !== page) {
      await flush();
      page = window;
    }
    const length = chunkLength(logicalBytes, chunk);
    const bytes = await capture.read(chunk * diskChunkBytes, length);
    if (bytes.byteLength !== length) {
      return invalid();
    }
    const descriptor = contentDescriptor(chunkType, bytes);
    await target.putBlob(descriptor, () => bytesBody(bytes));
    chunks.push({ ...descriptor, annotations: { [chunkKey]: String(chunk) } });
    previous = chunk;
  }
  await flush();
  const root = encodeManifest({
    schemaVersion: 2,
    mediaType: ociIndexType,
    artifactType: seal.kind === "snapshot" ? snapshotType : deltaType,
    annotations: { [logicalKey]: String(logicalBytes) },
    manifests: edges,
  });
  diskRoot(root);
  await target.pin(root);
  return root.descriptor;
}

export interface OpenDisk {
  readonly logicalBytes: number;
  /** A repeatable half-open range of the raw disk. */
  read(start?: number, end?: number): AsyncIterable<Uint8Array>;
}

/** Opens immutable raw bytes while fetching only the pages and chunks touched by a read. */
export async function openDisk(
  source: OciContentRepository,
  root: OciDescriptor,
): Promise<OpenDisk> {
  const chain: DiskRoot[] = [];
  const visited = new Set<string>();
  let current: OciDescriptor | undefined = root;
  while (current) {
    if (visited.has(current.digest)) {
      return invalid();
    }
    visited.add(current.digest);
    const manifest = await source.manifest(current.digest);
    checkDescriptor(current, manifest.descriptor);
    const parsed = diskRoot(manifest);
    if (chain.length > 0 && parsed.logicalBytes !== chain[0]?.logicalBytes) {
      return invalid();
    }
    chain.push(parsed);
    current = parsed.parent;
  }
  const first = chain[0];
  if (!first) {
    return invalid();
  }
  const { logicalBytes } = first;

  async function* read(
    start = 0,
    end = logicalBytes,
  ): AsyncIterable<Uint8Array> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > logicalBytes
    ) {
      return invalid();
    }
    const pages = new Map<number, ReadonlyMap<number, OciDescriptor>>();
    let previous = -1;
    for (let offset = start; offset < end; ) {
      const chunk = Math.floor(offset / diskChunkBytes);
      const window = Math.floor(chunk / chunksPerPage);
      if (window !== previous) {
        pages.clear();
        previous = window;
      }
      let descriptor: OciDescriptor | undefined;
      for (const [layer, disk] of chain.entries()) {
        const edge = disk.pages.get(window);
        if (!edge) {
          continue;
        }
        let page = pages.get(layer);
        if (!page) {
          const manifest = await source.manifest(edge.digest);
          checkDescriptor(edge, manifest.descriptor);
          page = diskPage(manifest, disk, window);
          pages.set(layer, page);
        }
        descriptor = page.get(chunk);
        if (descriptor) {
          break;
        }
      }
      if (!descriptor) {
        return invalid();
      }
      const bytes = await collectBytes(
        verifyBlobStream(descriptor, source.openBlob(descriptor)),
        descriptor.size,
      );
      const from = offset % diskChunkBytes;
      const to = Math.min(bytes.length, from + end - offset);
      yield bytes.subarray(from, to);
      offset += to - from;
    }
  }
  return { logicalBytes, read };
}
