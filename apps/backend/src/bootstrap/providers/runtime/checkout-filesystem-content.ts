import { posix } from "node:path";
import type {
  StorageReadResult,
  StorageReadRequest,
  StorageContentStream,
  StorageExportOptions,
  StorageByteRange,
} from "@hitchlet/contracts";
import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type {
  CheckoutContentPort,
  StorageContentSource,
} from "@hitchlet/sqlite/checkout-storage";
import {
  prefixedArchive,
  streamGenerator,
  type CheckoutTarEntry,
} from "./checkout-content-tar.js";
export interface CheckoutFilesystemView {
  entries(): Promise<AsyncGenerator<CheckoutTarEntry>>;
  /** Exact logical file only, no scan of unrelated filesystem payload. */
  fileEntries?(path: string): Promise<AsyncGenerator<CheckoutTarEntry>>;
  close(): Promise<void>;
}
const unsupported = (message: string) =>
  new CheckoutStorageError("storage_content_unsupported", message);
function resolveRange(size: number, range: StorageByteRange | undefined) {
  if (!range) return { start: 0, end: size - 1, length: size };
  if (!size)
    throw new CheckoutStorageError(
      "storage_range_not_satisfiable",
      "storage_range_not_satisfiable",
      size,
    );
  const start =
    "suffixLength" in range
      ? Math.max(0, size - range.suffixLength)
      : range.start;
  const end =
    "suffixLength" in range
      ? size - 1
      : Math.min(size - 1, range.endInclusive ?? size - 1);
  if (start >= size || end < start)
    throw new CheckoutStorageError(
      "storage_range_not_satisfiable",
      "storage_range_not_satisfiable",
      size,
    );
  return { start, end, length: end - start + 1 };
}
function cursor(name: string) {
  return Buffer.from(name, "utf8").toString("base64url");
}

/** The provider owns the immutable filesystem view; this adapter owns user-facing directory/file/export semantics. */
export function createCheckoutFilesystemContent<View>(native: {
  resolve(
    owner: string,
    versionId: string,
    sources: readonly StorageContentSource[],
    helper?: { versionId: string; sources: readonly StorageContentSource[] },
  ): Promise<View>;
  open(view: View): Promise<CheckoutFilesystemView>;
  scopedRead?(
    view: View,
    input: StorageReadRequest,
  ): Promise<StorageReadResult | undefined>;
}): CheckoutContentPort {
  return {
    async read(owner, versionId, input, sources): Promise<StorageReadResult> {
      const view = await native.resolve(owner, versionId, sources);
      const scoped = await native.scopedRead?.(view, input);
      if (scoped) return scoped;
      const helper = await native.open(view);
      let entries: AsyncGenerator<CheckoutTarEntry> | undefined;
      try {
        const direct =
          input.kind === "file" && helper.fileEntries !== undefined;
        entries = direct
          ? await helper.fileEntries!(input.path)
          : await helper.entries();
        if (input.kind === "directory") {
          const at = input.path ?? "",
            prefix = at ? at + "/" : "";
          let found = !at;
          const items = new Map<
            string,
            | { kind: "directory"; name: string }
            | { kind: "file"; name: string; sizeBytes: number }
          >();
          for await (const e of entries) {
            if (e.name === at && e.type === "5") found = true;
            if (!e.name.startsWith(prefix) || e.name === at) continue;
            const rest = e.name.slice(prefix.length),
              name = rest.split("/")[0]!;
            if (!name) continue;
            if (rest.includes("/") || e.type === "5") {
              items.set(name, { kind: "directory", name });
              found = true;
            } else if (e.type === "0" || e.type === "7")
              items.set(name, { kind: "file", name, sizeBytes: e.size });
          }
          if (!found) throw new CheckoutStorageError("not_found");
          const start = input.cursor
            ? Buffer.from(input.cursor, "base64url").toString("utf8")
            : "";
          const ordered = [...items.values()]
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .filter((i) => i.name > start);
          const limit = input.limit ?? 100,
            page = ordered.slice(0, limit);
          await helper.close();
          return {
            kind: "directory",
            items: page,
            nextCursor:
              ordered.length > limit ? cursor(page.at(-1)!.name) : null,
          };
        }
        // A manual iterator is necessary: returning from for-await closes the
        // archive before the streaming response has consumed the selected file.
        for (;;) {
          const next = await entries.next();
          if (next.done) break;
          const e = next.value;
          if (e.name !== input.path) {
            if (direct)
              throw unsupported("checkout_exact_file_receipt_changed");
            continue;
          }
          if (e.type !== "0" && e.type !== "7")
            throw unsupported(
              "checkout_content_link_or_special_file_unsupported",
            );
          const range = resolveRange(e.size, input.range);
          const source = entries;
          const body = streamGenerator(
            (async function* () {
              let offset = 0;
              try {
                for await (const part of e.data()) {
                  const after = offset + part.length,
                    start = Math.max(0, range.start - offset),
                    end = Math.min(part.length, range.end + 1 - offset);
                  if (end > start) yield part.subarray(start, end);
                  offset = after;
                  if (offset > range.end) break;
                }
              } finally {
                await source.return(undefined);
                await helper.close();
              }
            })(),
            async () => {
              await source.return(undefined);
              await helper.close();
            },
          );
          return {
            kind: "file",
            metadata: {
              fileName: posix.basename(input.path),
              contentType: "application/octet-stream",
              acceptRanges: true,
              contentLength: range.length,
              ...(input.range && {
                contentRange: {
                  start: range.start,
                  endInclusive: range.end,
                  totalBytes: e.size,
                },
              }),
            },
            body,
          };
        }
        throw new CheckoutStorageError("not_found");
      } catch (error) {
        await entries?.return(undefined);
        await helper.close();
        throw error;
      }
    },
    async export(
      owner,
      resource,
      slots,
      options: StorageExportOptions = {},
    ): Promise<StorageContentStream> {
      if (options.range)
        throw new CheckoutStorageError("storage_range_unsupported");
      const system = slots.find((slot) => slot.slot === "system");
      // Resolve all requested disks before committing response metadata. Each is read separately
      // from its own immutable helper, never from the original returned allocation.
      const views = await Promise.all(
        slots.map(async (slot) => ({
          slot: slot.slot,
          view: await native.resolve(
            owner,
            slot.versionId,
            slot.sources,
            system,
          ),
        })),
      );
      const helpers: { slot: string; helper: CheckoutFilesystemView }[] = [];
      const close = async () => {
        const results = await Promise.allSettled(
          helpers.map((h) => h.helper.close()),
        );
        const errors = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        if (errors.length)
          throw new AggregateError(
            errors.map((error) => error.reason),
            "checkout_content_cleanup_unconfirmed",
          );
      };
      try {
        for (const { slot, view } of views)
          helpers.push({ slot, helper: await native.open(view) });
      } catch (error) {
        await close();
        throw error;
      }
      const body = streamGenerator(
        (async function* () {
          try {
            for (const { slot, helper } of helpers) {
              try {
                yield* prefixedArchive(await helper.entries(), slot);
              } finally {
                await helper.close();
              }
            }
            yield new Uint8Array(1024);
          } finally {
            await close();
          }
        })(),
        close,
      );
      return {
        metadata: {
          fileName:
            (resource.kind === "version"
              ? resource.versionId
              : resource.checkoutId) + ".tar",
          contentType: "application/x-tar",
          representation: "filesystem",
          acceptRanges: false,
        },
        body,
      };
    },
  };
}
