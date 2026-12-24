import {
  DockerInspectionSchema,
  type DockerInspection,
  EnvironmentListQuerySchema,
  EnvironmentPageSchema,
  EnvironmentViewSchema,
} from "@hitchlet/contracts";
import type {
  CursorPage,
  EnvironmentListQuery,
  EnvironmentView,
  Id,
} from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import { readRequest } from "./request.js";
import { queryString, type HttpTransport } from "./transport.js";

/** Read the caller's environments and the engine facts exposed for each one. */
export interface EnvironmentQueries {
  list(query?: EnvironmentListQuery): Promise<CursorPage<EnvironmentView>>;
  get(environmentId: Id): Promise<EnvironmentView>;
  inspectDocker(environmentId: Id): Promise<DockerInspection>;
}

/**
 * Bind environment reads to the authenticated transport.
 * @param http - Transport shared with the ticket and session commands.
 * @returns Detached environment queries for this client.
 */
export function environmentQueries(http: HttpTransport): EnvironmentQueries {
  return {
    list: async (query = {}) =>
      http.request(
        `/v1/environments${queryString(readRequest(EnvironmentListQuerySchema, query))}`,
        "GET",
        undefined,
        (value) => parseResponse(EnvironmentPageSchema, value),
      ),
    get: async (environmentId) =>
      http.request(
        `/v1/environments/${encodeURIComponent(environmentId)}`,
        "GET",
        undefined,
        (value) => parseResponse(EnvironmentViewSchema, value),
      ),
    inspectDocker: (environmentId) =>
      http.request(
        `/v1/environments/${encodeURIComponent(environmentId)}/docker`,
        "GET",
        undefined,
        (value) => parseResponse(DockerInspectionSchema, value),
      ),
  };
}
