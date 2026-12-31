import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";

/** Native tar is never extracted on the Controller. All user paths are matched against lexical entries. */
export interface CheckoutTarEntry {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly link: string;
  readonly header: Buffer;
  data(): AsyncGenerator<Uint8Array>;
}

const sizeOf = (bytes: Buffer): number => {
  let number: number;
  if ((bytes[0]! & 0x80) !== 0) {
    const value = Buffer.from(bytes);
    value[0] = value[0]! & 0x7f;
    number = Number(BigInt("0x" + value.toString("hex")));
  } else
    number = parseInt(
      bytes.toString("ascii").replace(/\0.*$/u, "").trim() || "0",
      8,
    );
  if (!Number.isSafeInteger(number) || number < 0)
    throw new CheckoutStorageError(
      "storage_content_unsupported",
      "invalid_native_tar_size",
    );
  return number;
};
const textOf = (bytes: Buffer) => bytes.toString("utf8").replace(/\0.*$/su, "");
export function archiveName(name: string): string {
  const value = name.replace(/^(?:\.\/|\/)+/u, "").replace(/\/$/u, "");
  if (value === "." || value === "") return "";
  if (
    value
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          /[\\\u0000-\u001f\u007f]/u.test(part),
      )
  )
    throw new CheckoutStorageError(
      "storage_content_unsupported",
      "invalid_native_archive_path",
    );
  return value;
}
function pax(body: Buffer): Record<string, string> {
  let cursor = 0;
  const result: Record<string, string> = {};
  while (cursor < body.length) {
    const sep = body.indexOf(32, cursor);
    if (sep < 0) throw new Error("invalid_pax");
    const length = Number(body.toString("ascii", cursor, sep));
    if (
      !Number.isSafeInteger(length) ||
      length <= sep - cursor + 1 ||
      cursor + length > body.length
    )
      throw Error("invalid_pax");
    const item = body.toString("utf8", sep + 1, cursor + length - 1),
      eq = item.indexOf("=");
    if (eq < 1) throw Error("invalid_pax");
    result[item.slice(0, eq)] = item.slice(eq + 1);
    cursor += length;
  }
  return result;
}

/** One streaming tar cursor; interrupted reads cancel the underlying authenticated HTTP body. */
export class CheckoutTarReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array = new Uint8Array();
  private remaining = 0;
  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }
  private async chunk(max: number): Promise<Uint8Array> {
    while (!this.pending.length) {
      const next = await this.reader.read();
      if (next.done) throw Error("native_tar_truncated");
      this.pending = next.value;
    }
    const part = this.pending.subarray(0, max);
    this.pending = this.pending.subarray(part.length);
    return part;
  }
  private async bytes(size: number): Promise<Buffer> {
    const out = Buffer.alloc(size);
    let at = 0;
    while (at < size) {
      const part = await this.chunk(size - at);
      out.set(part, at);
      at += part.length;
    }
    return out;
  }
  private async *payload(): AsyncGenerator<Uint8Array> {
    while (this.remaining) {
      const part = await this.chunk(Math.min(this.remaining, 65536));
      this.remaining -= part.length;
      yield part;
    }
  }
  async *entries(): AsyncGenerator<CheckoutTarEntry> {
    let extensions: Record<string, string> = {},
      global: Record<string, string> = {};
    try {
      for (;;) {
        const header = await this.bytes(512);
        if (header.every((byte) => byte === 0)) return;
        const expected = sizeOf(header.subarray(148, 156));
        const check = Buffer.from(header);
        check.fill(32, 148, 156);
        if (check.reduce((sum, byte) => sum + byte, 0) !== expected)
          throw Error("native_tar_checksum");
        const rawSize = sizeOf(header.subarray(124, 136)),
          type = String.fromCharCode(header[156] || 48);
        if (["x", "g", "L", "K"].includes(type)) {
          if (rawSize > 16 * 1024 * 1024)
            throw Error("native_tar_metadata_invalid");
          const data = await this.bytes(rawSize),
            padding = (512 - (rawSize % 512)) % 512;
          if (padding) await this.bytes(padding);
          if (type === "g") global = { ...global, ...pax(data) };
          else if (type === "x") extensions = { ...extensions, ...pax(data) };
          else
            extensions = {
              ...extensions,
              [type === "L" ? "path" : "linkpath"]: textOf(data),
            };
          continue;
        }
        const ext = { ...global, ...extensions };
        extensions = {};
        const prefix = textOf(header.subarray(345, 500)),
          rawName = textOf(header.subarray(0, 100));
        const name = archiveName(
            ext.path ?? (prefix ? prefix + "/" + rawName : rawName),
          ),
          size = ext.size === undefined ? rawSize : Number(ext.size);
        if (!Number.isSafeInteger(size) || size < 0)
          throw Error("native_tar_size_invalid");
        this.remaining = size;
        yield {
          name,
          type,
          size,
          link: ext.linkpath ?? textOf(header.subarray(157, 257)),
          header,
          data: () => this.payload(),
        };
        for await (const _ of this.payload()) {
        } // caller may only need a name or prefix
        const padding = (512 - (size % 512)) % 512;
        if (padding) await this.bytes(padding);
      }
    } finally {
      await this.reader.cancel().catch(() => undefined);
      this.reader.releaseLock();
    }
  }
}

export function streamGenerator(
  generator: AsyncGenerator<Uint8Array>,
  closed?: () => Promise<void>,
): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      try {
        const next = await generator.next();
        if (next.done) {
          await closed?.();
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        try {
          await closed?.();
        } finally {
          controller.error(error);
        }
      }
    },
    async cancel() {
      try {
        await generator.return(undefined);
      } finally {
        await closed?.();
      }
    },
  });
}
const octal = (
  header: Buffer,
  offset: number,
  length: number,
  value: number,
) => {
  const digits = value.toString(8);
  if (digits.length >= length) throw Error("tar_number_overflow");
  header.fill(0, offset, offset + length);
  header.write(digits.padStart(length - 1, "0"), offset, "ascii");
};
function checksum(header: Buffer) {
  header.fill(32, 148, 156);
  header.write(
    header
      .reduce((sum, b) => sum + b, 0)
      .toString(8)
      .padStart(6, "0"),
    148,
    6,
    "ascii",
  );
  header[154] = 0;
  header[155] = 32;
}
function paxLine(key: string, value: string) {
  const payload = Buffer.from(" " + key + "=" + value + "\n");
  let size = payload.length + 1;
  while (String(size).length + payload.length !== size)
    size = String(size).length + payload.length;
  return Buffer.concat([Buffer.from(String(size)), payload]);
}
function paxHeader(size: number) {
  const h = Buffer.alloc(512);
  h.write("PaxHeader", 0);
  octal(h, 100, 8, 0o600);
  octal(h, 108, 8, 0);
  octal(h, 116, 8, 0);
  octal(h, 124, 12, size);
  octal(h, 136, 12, 0);
  h[156] = 120;
  h.write("ustar\0", 257);
  h.write("00", 263);
  checksum(h);
  return h;
}
/** Prefix each disk in a checkout export without extracting or buffering file contents. */
export async function* prefixedArchive(
  entries: AsyncGenerator<CheckoutTarEntry>,
  prefix: string,
): AsyncGenerator<Uint8Array> {
  try {
    for await (const entry of entries) {
      if (!["0", "1", "2", "5", "7"].includes(entry.type)) continue; // no special device or FIFO payloads
      const full = prefix
        ? entry.name
          ? prefix + "/" + entry.name
          : prefix
        : entry.name;
      if (!full) continue;
      const links =
        entry.type === "1" && entry.link
          ? prefix
            ? prefix + "/" + archiveName(entry.link)
            : archiveName(entry.link)
          : entry.link;
      const records = [
        paxLine("path", full),
        ...(links ? [paxLine("linkpath", links)] : []),
        paxLine("size", String(entry.size)),
      ];
      const data = Buffer.concat(records);
      yield paxHeader(data.length);
      yield data;
      const p = (512 - (data.length % 512)) % 512;
      if (p) yield Buffer.alloc(p);
      const header = Buffer.from(entry.header);
      header.fill(0, 0, 100);
      header.write("checkout-entry", 0);
      header.fill(0, 345, 500);
      header.fill(0, 157, 257);
      checksum(header);
      yield header;
      for await (const chunk of entry.data()) yield chunk;
      const padding = (512 - (entry.size % 512)) % 512;
      if (padding) yield Buffer.alloc(padding);
    }
  } finally {
    await entries.return(undefined);
  }
}
