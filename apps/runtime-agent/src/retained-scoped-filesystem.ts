import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  VmRetainedContentQuerySchema,
  type VmRetainedContentQuery,
  type VmRetainedContentMetadata,
} from "@hitchlet/contracts/internal";

export class RetainedScopedReadError extends Error {
  constructor(
    readonly status: 404 | 416,
    readonly size?: number,
  ) {
    super("retained_scoped_read_unavailable");
  }
}
export interface ScopedRead {
  metadata: VmRetainedContentMetadata;
  chunks: AsyncIterator<Buffer>;
  close(): Promise<void>;
}
/** Only the already verified private immutable read-only mount is accepted as root.
 * No filesystem path crosses the device boundary, no links or special files followed.
 */
export async function openRetainedScopedFilesystem(
  root: string,
  input: VmRetainedContentQuery,
  signal?: AbortSignal,
): Promise<ScopedRead> {
  const query = VmRetainedContentQuerySchema.parse(input),
    rootFacts = await lstat(root);
  if (!rootFacts.isDirectory() || (await realpath(root)) !== root)
    throw Error("retained_mount_root_changed");
  let path = root;
  let facts = rootFacts;
  try {
    for (const part of query.path?.split("/") ?? []) {
      signal?.throwIfAborted();
      if (!facts.isDirectory()) throw new RetainedScopedReadError(404);
      path = join(path, part);
      facts = await lstat(path);
      if (facts.isSymbolicLink() || facts.dev !== rootFacts.dev)
        throw new RetainedScopedReadError(404);
    }
  } catch (e) {
    if (
      (e as NodeJS.ErrnoException).code === "ENOENT" ||
      (e as NodeJS.ErrnoException).code === "ENOTDIR"
    )
      throw new RetainedScopedReadError(404);
    throw e;
  }
  if (query.kind === "directory") {
    if (!facts.isDirectory()) throw new RetainedScopedReadError(404);
    const start = query.cursor
      ? Buffer.from(query.cursor, "base64url").toString("utf8")
      : "";
    const limit = query.limit ?? 100;
    const items: Extract<
      VmRetainedContentMetadata,
      { kind: "directory" }
    >["items"] = [];
    for await (const entry of await opendir(path)) {
      signal?.throwIfAborted();
      if (
        entry.name <= start ||
        entry.name.length > 255 ||
        /[\/\\\x00-\x1f\x7f]/u.test(entry.name) ||
        /^[a-z]:/iu.test(entry.name) ||
        !(entry.isDirectory() || entry.isFile())
      )
        continue;
      const stat = await lstat(join(path, entry.name));
      if (stat.dev !== rootFacts.dev || !(stat.isDirectory() || stat.isFile()))
        continue;
      if (stat.isFile() && !Number.isSafeInteger(stat.size))
        throw Error("retained_file_size_overflow");
      items.push(
        stat.isDirectory()
          ? { kind: "directory", name: entry.name }
          : { kind: "file", name: entry.name, sizeBytes: stat.size },
      );
      items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      if (items.length > limit + 1) items.pop();
    }
    const more = items.length > limit;
    if (more) items.pop();
    return {
      metadata: {
        kind: "directory",
        items,
        nextCursor: more
          ? Buffer.from(items.at(-1)!.name).toString("base64url")
          : null,
      },
      chunks: (async function* () {})(),
      async close() {},
    };
  }
  if (!facts.isFile() || !Number.isSafeInteger(facts.size))
    throw new RetainedScopedReadError(404);
  const size = facts.size,
    range = query.range;
  const start = range
    ? "suffixLength" in range
      ? Math.max(0, size - range.suffixLength)
      : range.start
    : 0;
  const end =
    range && "start" in range
      ? Math.min(size - 1, range.endInclusive ?? size - 1)
      : size - 1;
  if (range && (!size || start >= size || end < start))
    throw new RetainedScopedReadError(416, size);
  const length = end - start + 1;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= handle.close());
  try {
    const actual = await handle.stat();
    if (
      actual.dev !== facts.dev ||
      actual.ino !== facts.ino ||
      actual.size !== size ||
      !actual.isFile()
    )
      throw Error("retained_file_identity_changed");
  } catch (e) {
    await close();
    throw e;
  }
  const chunks = (async function* () {
    try {
      let position = start;
      while (position <= end) {
        signal?.throwIfAborted();
        const buffer = Buffer.allocUnsafe(
          Math.min(256 * 1024, end - position + 1),
        );
        const { bytesRead } = await handle.read(
          buffer,
          0,
          buffer.length,
          position,
        );
        if (bytesRead === 0) throw Error("retained_file_short_read");
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
      }
    } finally {
      await close();
    }
  })();
  return {
    metadata: {
      kind: "file",
      metadata: {
        fileName: basename(query.path),
        contentType: "application/octet-stream",
        acceptRanges: true,
        contentLength: length,
        ...(range && {
          contentRange: { start, endInclusive: end, totalBytes: size },
        }),
      },
    },
    chunks,
    close,
  };
}
