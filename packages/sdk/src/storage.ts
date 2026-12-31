import {
  CheckoutViewSchema,
  CursorPageSchema,
  PageQuerySchema,
  SaveReceiptSchema,
  StorageByteRangeSchema,
  StorageDirectoryReadSchema,
  StorageOperationViewSchema,
  StorageReadRequestSchema,
  StorageReferenceListQuerySchema,
  StorageReferenceViewSchema,
  StorageResourceRefSchema,
  StorageStreamMetadataSchema,
  StorageUsageSchema,
  StorageVersionListQuerySchema,
  StorageVersionViewSchema,
} from "@hitchlet/contracts";
import type {
  StorageByteRange,
  StorageClient,
  StorageResourceRef,
} from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import {
  ComputeClientError,
  queryString,
  type HttpTransport,
} from "./transport.js";

const root = "/v1/storage";

function storagePath(resource: StorageResourceRef) {
  const valid = readRequest(StorageResourceRefSchema, resource);
  return valid.kind === "version"
    ? `${root}/versions/${encodeURIComponent(valid.versionId)}`
    : `${root}/checkouts/${encodeURIComponent(valid.checkoutId)}`;
}

function rangeHeader(range: StorageByteRange): string {
  const parsed = readRequest(StorageByteRangeSchema, range);
  return "suffixLength" in parsed
    ? `bytes=-${parsed.suffixLength}`
    : `bytes=${parsed.start}-${parsed.endInclusive ?? ""}`;
}

function downloadFileName(disposition: string | null) {
  if (disposition === null) return undefined;
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/iu.exec(
    disposition,
  )?.[1];
  if (encoded !== undefined) return decodeURIComponent(encoded.trim());
  const plain =
    /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+))/iu.exec(
      disposition,
    );
  return plain?.[1]?.replace(/\\(.)/gu, "$1") ?? plain?.[2]?.trim();
}

function readStream(
  response: Response,
  contentType: "application/octet-stream" | "application/x-tar",
  ranged: boolean,
) {
  const { headers, body, status } = response;
  try {
    const servedType = headers
      .get("Content-Type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    const length = headers.get("Content-Length");
    const range = headers.get("Content-Range");
    const match =
      range === null ? null : /^bytes (\d+)-(\d+)\/(\d+)$/iu.exec(range);
    if (
      !body ||
      servedType !== contentType ||
      (length !== null && !/^\d+$/u.test(length)) ||
      (range !== null && !match) ||
      (status === 206) !== (match !== null) ||
      (ranged && status !== 206)
    )
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message:
          "The storage download has invalid stream headers or a missing byte stream.",
      });
    const metadata = parseResponse(StorageStreamMetadataSchema, {
      fileName: downloadFileName(headers.get("Content-Disposition")),
      contentType,
      ...(headers.get("X-Hitchlet-Storage-Representation") === null
        ? {}
        : { representation: headers.get("X-Hitchlet-Storage-Representation") }),
      acceptRanges:
        headers.get("Accept-Ranges")?.trim().toLowerCase() === "bytes",
      ...(length === null ? {} : { contentLength: Number(length) }),
      ...(match
        ? {
            contentRange: {
              start: Number(match[1]),
              endInclusive: Number(match[2]),
              totalBytes: Number(match[3]),
            },
          }
        : {}),
    });
    return { metadata, body };
  } catch (error) {
    void body?.cancel().catch(() => {});
    throw error;
  }
}

function readStorageItem<Item>(
  value: unknown,
  schema: { parse(value: unknown): Item; safeParse(value: unknown): unknown },
  id: string,
  getId: (item: Item) => string,
): Item {
  const item = parseResponse(schema, value);
  if (getId(item) !== id)
    throw new ComputeClientError({
      code: "INVALID_RESPONSE",
      message: "The server returned a different storage record.",
    });
  return item;
}

/** Bind the consumer Storage API to the same authenticated client as Tickets. */
export function storageRequests(http: HttpTransport): StorageClient {
  const versionPage = CursorPageSchema(StorageVersionViewSchema);
  const checkoutPage = CursorPageSchema(CheckoutViewSchema);
  const referencePage = CursorPageSchema(StorageReferenceViewSchema);
  const operationPath = (id: string) =>
    `${root}/operations/${encodeURIComponent(id)}`;
  return {
    versions: {
      async list(query = {}) {
        const search = queryString(
          readRequest(StorageVersionListQuerySchema, query),
        );
        return http.request(
          `${root}/versions${search}`,
          "GET",
          undefined,
          (value) => parseResponse(versionPage, value),
        );
      },
      async get(id) {
        return http.request(
          `${root}/versions/${encodeURIComponent(id)}`,
          "GET",
          undefined,
          (value) =>
            readStorageItem(
              value,
              StorageVersionViewSchema,
              id,
              (version) => version.versionId,
            ),
        );
      },
    },
    checkouts: {
      async list(query = {}) {
        const search = queryString(readRequest(PageQuerySchema, query));
        return http.request(
          `${root}/checkouts${search}`,
          "GET",
          undefined,
          (value) => parseResponse(checkoutPage, value),
        );
      },
      async get(id) {
        return http.request(
          `${root}/checkouts/${encodeURIComponent(id)}`,
          "GET",
          undefined,
          (value) =>
            readStorageItem(
              value,
              CheckoutViewSchema,
              id,
              (checkout) => checkout.checkoutId,
            ),
        );
      },
    },
    operations: {
      async get(id) {
        return http.request(operationPath(id), "GET", undefined, (value) =>
          readStorageItem(
            value,
            StorageOperationViewSchema,
            id,
            (operation) => operation.id,
          ),
        );
      },
      async saveReceipt(id) {
        return http.request(
          `${operationPath(id)}/save-receipt`,
          "GET",
          undefined,
          (value) =>
            value === null
              ? null
              : readStorageItem(
                  value,
                  SaveReceiptSchema,
                  id,
                  (receipt) => receipt.operationId,
                ),
        );
      },
      async retry(id, options = {}) {
        return http.request(
          `${operationPath(id)}/retry`,
          "POST",
          {},
          (value) =>
            readStorageItem(
              value,
              StorageOperationViewSchema,
              id,
              (operation) => operation.id,
            ),
          { key: options.idempotencyKey ?? randomKey() },
        );
      },
    },
    async usage() {
      return http.request(`${root}/usage`, "GET", undefined, (value) =>
        parseResponse(StorageUsageSchema, value),
      );
    },
    async read(request) {
      const input = readRequest(StorageReadRequestSchema, request);
      const slot = "slot" in input ? input.slot : undefined;
      const common = {
        kind: input.kind,
        path: input.path,
        slotKind: slot?.kind,
        slotId: slot?.kind === "workspace" ? slot.slotId : undefined,
      };
      const path = `${storagePath(input.resource)}/files`;
      if (input.kind === "directory") {
        const search = queryString({
          ...common,
          cursor: input.cursor,
          limit: input.limit,
        });
        return http.request(path + search, "GET", undefined, (value) =>
          parseResponse(StorageDirectoryReadSchema, value),
        );
      }
      const range =
        input.range === undefined ? undefined : rangeHeader(input.range);
      return http.request(
        path + queryString(common),
        "GET",
        undefined,
        (_, response) => ({
          kind: "file",
          ...readStream(
            response,
            "application/octet-stream",
            range !== undefined,
          ),
        }),
        {
          download: {
            accept: "application/octet-stream",
            ...(range === undefined ? {} : { range }),
          },
        },
      );
    },
    async export(resource, options = {}) {
      const range =
        options.range === undefined ? undefined : rangeHeader(options.range);
      return http.request(
        `${storagePath(resource)}/export`,
        "GET",
        undefined,
        (_, response) =>
          readStream(response, "application/x-tar", range !== undefined),
        {
          download: {
            accept: "application/x-tar",
            ...(range === undefined ? {} : { range }),
          },
        },
      );
    },
    async derive(resource, options = {}) {
      const path = storagePath(resource);
      return http.request(
        `${path}/derive`,
        "POST",
        {},
        (value) => {
          const reference = parseResponse(StorageReferenceViewSchema, value);
          if (storagePath(reference.resource) !== path)
            throw new ComputeClientError({
              code: "INVALID_RESPONSE",
              message:
                "The storage reference points to a different immutable resource.",
            });
          return reference;
        },
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    async archive(resource, options = {}) {
      return http.request(
        `${storagePath(resource)}/archive`,
        "POST",
        {},
        (value) => {
          const operation = parseResponse(StorageOperationViewSchema, value);
          if (operation.kind !== "archive")
            throw new ComputeClientError({
              code: "INVALID_RESPONSE",
              message:
                "The archive request returned a different operation kind.",
            });
          return { ...operation, kind: "archive" as const };
        },
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    references: {
      async list(query = {}) {
        const { resource, ...page } = readRequest(
          StorageReferenceListQuerySchema,
          query,
        );
        const filter =
          resource?.kind === "version"
            ? { versionId: resource.versionId }
            : resource
              ? { checkoutId: resource.checkoutId }
              : {};
        const search = queryString({ ...page, ...filter });
        const expected = resource ? storagePath(resource) : undefined;
        return http.request(
          `${root}/references${search}`,
          "GET",
          undefined,
          (value) => {
            const result = parseResponse(referencePage, value);
            if (
              expected !== undefined &&
              result.items.some(
                (reference) => storagePath(reference.resource) !== expected,
              )
            )
              throw new ComputeClientError({
                code: "INVALID_RESPONSE",
                message:
                  "The reference page contains a different storage resource.",
              });
            return result;
          },
        );
      },
      async release(id, options = {}) {
        return http.request(
          `${root}/references/${encodeURIComponent(id)}`,
          "DELETE",
          undefined,
          (value) => {
            const operation = parseResponse(StorageOperationViewSchema, value);
            if (operation.kind !== "release")
              throw new ComputeClientError({
                code: "INVALID_RESPONSE",
                message:
                  "The release request returned a different operation kind.",
              });
            return { ...operation, kind: "release" as const };
          },
          { key: options.idempotencyKey ?? randomKey(), keyOnRead: true },
        );
      },
    },
  };
}
