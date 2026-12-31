import { StorageSchemas } from "@hitchlet/contracts";
import type { StorageClient } from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import {
  ComputeClientError,
  queryString,
  type HttpTransport,
} from "./transport.js";

const root = "/v1/storage";

/** Bind the ordinary Storage API to the same authenticated client as Tickets. */
export function storageRequests(http: HttpTransport): StorageClient {
  const checkout = (id: string) =>
    `${root}/checkouts/${encodeURIComponent(readRequest(StorageSchemas.id, id))}`;
  const receipt = (id: string) =>
    `${root}/receipts/${encodeURIComponent(readRequest(StorageSchemas.id, id))}`;

  return {
    async list(query = {}) {
      const search = queryString(readRequest(StorageSchemas.listQuery, query));
      return http.request(
        `${root}/checkouts${search}`,
        "GET",
        undefined,
        (value) => parseResponse(StorageSchemas.checkoutPage, value),
      );
    },
    async get(id) {
      return http.request(checkout(id), "GET", undefined, (value) => {
        const result = parseResponse(StorageSchemas.checkout, value);
        if (result.checkoutId !== id)
          throw new ComputeClientError({
            code: "INVALID_RESPONSE",
            message: "The server returned a different checkout.",
          });
        return result;
      });
    },
    async receipt(id) {
      return http.request(receipt(id), "GET", undefined, (value) => {
        const result = parseResponse(StorageSchemas.receipt, value);
        if (result.receiptId !== id)
          throw new ComputeClientError({
            code: "INVALID_RESPONSE",
            message: "The server returned a different storage receipt.",
          });
        return result;
      });
    },
    async read(id, input) {
      const search = queryString(readRequest(StorageSchemas.readQuery, input));
      return http.request(
        `${checkout(id)}/files${search}`,
        "GET",
        undefined,
        (value) => {
          const result = parseResponse(StorageSchemas.fileView, value);
          if (result.checkoutId !== id || result.slotId !== input.slotId)
            throw new ComputeClientError({
              code: "INVALID_RESPONSE",
              message:
                "The server returned files from a different checkout slot.",
            });
          return result;
        },
      );
    },
    async export(id, input, options = {}) {
      return http.request(
        `${checkout(id)}/export`,
        "POST",
        readRequest(StorageSchemas.exportRequest, input),
        (value) => parseResponse(StorageSchemas.operation, value),
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    async derive(id, input, options = {}) {
      return http.request(
        `${checkout(id)}/derive`,
        "POST",
        readRequest(StorageSchemas.deriveRequest, input),
        (value) => parseResponse(StorageSchemas.operation, value),
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    async archive(id, options = {}) {
      return http.request(
        `${checkout(id)}/archive`,
        "POST",
        {},
        (value) => parseResponse(StorageSchemas.operation, value),
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    async retry(id, options = {}) {
      return http.request(
        `${receipt(id)}/retry`,
        "POST",
        {},
        (value) => parseResponse(StorageSchemas.operation, value),
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
    async release(id, options = {}) {
      return http.request(
        checkout(id),
        "DELETE",
        {},
        (value) => parseResponse(StorageSchemas.operation, value),
        { key: options.idempotencyKey ?? randomKey() },
      );
    },
  };
}
