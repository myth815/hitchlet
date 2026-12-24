import {
  ImageSummaryPageSchema,
  ImageVersionViewSchema,
  PageQuerySchema,
} from "@hitchlet/contracts";
import type { ImageCatalogClient } from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import { readRequest } from "./request.js";
import { queryString, type HttpTransport } from "./transport.js";

/**
 * Bind image reads to the authorized catalog of the current client.
 * @param http - Transport shared with other consumer commands.
 * @returns The image list and immutable version lookup.
 */
export function imageQueries(http: HttpTransport): ImageCatalogClient {
  return {
    list: async (query = {}) => {
      const { cursor, limit } = readRequest(PageQuerySchema, query);
      const suffix = queryString({ cursor, limit });
      return http.request(`/v1/images${suffix}`, "GET", undefined, (value) =>
        parseResponse(ImageSummaryPageSchema, value),
      );
    },
    getVersion: (versionId) =>
      http.request(
        `/v1/image-versions/${encodeURIComponent(versionId)}`,
        "GET",
        undefined,
        (value) => parseResponse(ImageVersionViewSchema, value),
      ),
  };
}
