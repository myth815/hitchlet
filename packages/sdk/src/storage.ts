import {
  CheckoutViewSchema,
  CursorPageSchema,
  PageQuerySchema,
  StorageOperationViewSchema,
  StorageUsageSchema,
  StorageVersionListQuerySchema,
  StorageVersionViewSchema,
} from "@hitchlet/contracts";
import type { StorageClient } from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import { readRequest } from "./request.js";
import {
  ComputeClientError,
  queryString,
  type HttpTransport,
} from "./transport.js";

const root = "/v1/storage";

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
        return http.request(
          `${root}/operations/${encodeURIComponent(id)}`,
          "GET",
          undefined,
          (value) =>
            readStorageItem(
              value,
              StorageOperationViewSchema,
              id,
              (operation) => operation.id,
            ),
        );
      },
    },
    async usage() {
      return http.request(`${root}/usage`, "GET", undefined, (value) =>
        parseResponse(StorageUsageSchema, value),
      );
    },
  };
}
