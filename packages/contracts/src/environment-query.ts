import type { CursorPage } from "./common.js";
import type { EnvironmentListQuery, EnvironmentView } from "./schemas.js";

/** Scoped environment lookups available to application entrypoints. */
export interface EnvironmentQueryService {
  /**
   * Returns a page of environments for the current scope.
   * @param consumerId - Restricts results to the specified Ticket owner when present.
   * @param includeTopology - Includes management-only relationships when authorized.
   * @param query - List query accepted at the API boundary.
   * @returns Scoped environment records and their continuation cursor.
   */
  environments(
    consumerId: string | null,
    includeTopology: boolean,
    query: EnvironmentListQuery,
  ): Promise<CursorPage<EnvironmentView>>;

  /**
   * Looks up the same environment across lease changes and release.
   * @param consumerId - Restricts the lookup to the specified Ticket owner when present.
   * @param includeTopology - Includes authorized topology fields.
   * @param id - Stable allocation identity.
   * @returns The scoped environment or null when unavailable.
   */
  environment(
    consumerId: string | null,
    includeTopology: boolean,
    id: string,
  ): Promise<EnvironmentView | null>;

  /**
   * Reads the exact Ticket relation required by management authorization.
   * @param id - Stable allocation identity.
   * @returns The associated Ticket identifier, if any.
   */
  environmentTicket(id: string): Promise<string | null>;
}
