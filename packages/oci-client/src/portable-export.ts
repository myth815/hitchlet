import { ArtifactRegistryError } from "./session.js";
import type { OpenDisk } from "./disk-archive.js";

const blockBytes = 512;
const largestTarSize = 0o77777777777;
const endBlocks = Buffer.alloc(blockBytes * 2);

export interface PortableDisk {
  /** Stable safe tar member name supplied by Storage (for example system.raw). */
  readonly name: string;
  readonly disk: OpenDisk;
}

export interface PortableExport {
  readonly sizeBytes: number;
  read(start?: number, end?: number): AsyncIterable<Uint8Array>;
}

interface ExportEntry {
  readonly prefix: Buffer;
  readonly disk: OpenDisk;
  readonly padding: Buffer;
}

function header(name: string, size: number, type: "0" | "x"): Buffer {
  const block = Buffer.alloc(blockBytes);
  block.write(name, 0, 100, "ascii");
  block.write("0000644\0", 100, "ascii");
  block.write("0000000\0", 108, "ascii");
  block.write("0000000\0", 116, "ascii");
  block.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  block.write("00000000000\0", 136, "ascii");
  block.fill(32, 148, 156);
  block.write(type, 156, "ascii");
  block.write("ustar\0" + "00", 257, "ascii");
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return block;
}

function padding(size: number): Buffer {
  return Buffer.alloc((blockBytes - (size % blockBytes)) % blockBytes);
}

function memberHeader(name: string, size: number): Buffer {
  if (size <= largestTarSize) {
    return header(name, size, "0");
  }
  const value = " size=" + String(size) + "\n";
  let length = value.length + 1;
  while (length !== value.length + String(length).length) {
    length = value.length + String(length).length;
  }
  const pax = Buffer.from(String(length) + value);
  return Buffer.concat([
    header("PaxHeader", pax.length, "x"),
    pax,
    padding(pax.length),
    header(name, 0, "0"),
  ]);
}

/** Builds a deterministic PAX tar index without opening any disk payload. */
export function exportDisks(disks: readonly PortableDisk[]): PortableExport {
  if (disks.some(({ disk }) => disk.logicalBytes === 0))
    throw new ArtifactRegistryError("artifact_invalid");
  return exportMembers(disks);
}

/** Same deterministic tar framing for exact native members, including empty files. */
export function exportMembers(disks: readonly PortableDisk[]): PortableExport {
  if (disks.length === 0) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  const names = new Set<string>();
  const entries: ExportEntry[] = [];
  let sizeBytes = endBlocks.length;
  for (const { name, disk } of disks) {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/u.test(name) ||
      names.has(name) ||
      !Number.isSafeInteger(disk.logicalBytes) ||
      disk.logicalBytes < 0
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    names.add(name);
    const prefix = memberHeader(name, disk.logicalBytes);
    const pad = padding(disk.logicalBytes);
    entries.push({ prefix, disk, padding: pad });
    sizeBytes += prefix.length + disk.logicalBytes + pad.length;
    if (!Number.isSafeInteger(sizeBytes)) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
  }

  async function* read(start = 0, end = sizeBytes): AsyncIterable<Uint8Array> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > sizeBytes
    ) {
      throw new RangeError("invalid byte range");
    }
    let position = 0;
    function clip(length: number): [number, number] {
      const from = Math.max(0, start - position);
      const to = Math.min(length, end - position);
      position += length;
      return [from, to];
    }

    for (const entry of entries) {
      const [headerStart, headerEnd] = clip(entry.prefix.length);
      if (headerStart < headerEnd) {
        yield entry.prefix.subarray(headerStart, headerEnd);
      }
      const [diskStart, diskEnd] = clip(entry.disk.logicalBytes);
      if (diskStart < diskEnd) {
        yield* entry.disk.read(diskStart, diskEnd);
      }
      const [padStart, padEnd] = clip(entry.padding.length);
      if (padStart < padEnd) {
        yield entry.padding.subarray(padStart, padEnd);
      }
      if (position >= end) {
        return;
      }
    }
    const [endStart, endEnd] = clip(endBlocks.length);
    if (endStart < endEnd) {
      yield endBlocks.subarray(endStart, endEnd);
    }
  }
  return { sizeBytes, read };
}
