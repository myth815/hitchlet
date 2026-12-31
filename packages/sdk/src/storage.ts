import {
  CheckoutViewSchema,
  CursorPageSchema,
  PageQuerySchema,
  SaveReceiptSchema,
  StorageDirectoryViewSchema,
  StorageExportMetadataSchema,
  StorageFileMetadataSchema,
  StorageOperationViewSchema,
  StorageReadRequestSchema,
  StorageReferenceListQuerySchema,
  StorageReferenceViewSchema,
  StorageResourceRefSchema,
  StorageUsageSchema,
  StorageVersionListQuerySchema,
  StorageVersionViewSchema,
} from "@hitchlet/contracts";
import type {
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

function downloadRange(range: string | undefined) {
  if (range === undefined) return {};
  if (!/^bytes=(?:\d+-\d*|-\d+)$/u.test(range))
    throw new ComputeClientError({
      code: "INVALID_REQUEST",
      message: "Storage downloads accept a single byte range.",
    });
  return { range };
}

function readStream<Metadata>(
  response: Response,
  schema: {
    parse(value: unknown): Metadata;
    safeParse(value: unknown): unknown;
  },
  range?: string,
) {
  const header = response.headers.get("X-Hitchlet-Storage-Metadata");
  const body = response.body;
  try {
    if (!header || !body || (range !== undefined && response.status !== 206))
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message:
          "The storage download is missing its verified metadata, byte stream or requested range.",
      });
    return { metadata: parseResponse(schema, JSON.parse(header)), body };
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
            readStorageItem(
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
      const { resource, range, ...query } = readRequest(
        StorageReadRequestSchema,
        request,
      );
      return http.request(
        `${storagePath(resource)}/files${queryString(query)}`,
        "GET",
        undefined,
        (value, response) =>
          value === undefined
            ? {
                kind: "file",
                ...readStream(response, StorageFileMetadataSchema, range),
              }
            : parseResponse(StorageDirectoryViewSchema, value),
        {
          download: {
            accept: "application/json, application/octet-stream",
            ...downloadRange(range),
          },
        },
      );
    },
    async export(resource, options = {}) {
      return http.request(
        `${storagePath(resource)}/export`,
        "GET",
        undefined,
        (_, response) =>
          readStream(response, StorageExportMetadataSchema, options.range),
        {
          download: {
            accept: "application/x-tar",
            ...downloadRange(options.range),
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
        (value) => parseResponse(StorageOperationViewSchema, value),
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    references: {
      async list(query) {
        const filters = readRequest(StorageReferenceListQuerySchema, query);
        const search = queryString(filters);
        const expected = storagePath(
          "versionId" in filters
            ? { kind: "version", versionId: filters.versionId }
            : { kind: "checkout", checkoutId: filters.checkoutId },
        );
        return http.request(
          `${root}/references${search}`,
          "GET",
          undefined,
          (value) => {
            const result = parseResponse(referencePage, value);
            if (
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
          (value) => parseResponse(StorageOperationViewSchema, value),
          { key: options.idempotencyKey ?? randomKey(), keyOnRead: true },
        );
      },
    },
  };
}
