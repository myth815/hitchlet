import type {
  CursorPage,
  EnvironmentListQuery,
  EnvironmentView,
} from "@hitchlet/contracts";
import { cursorDecode, cursorEncode } from "./cursor.js";

/** Portable request for a scoped page of environment records. */
export interface EnvironmentPageRequest {
  readonly consumerId: string | null;
  readonly includeTopology: boolean;
  readonly filter: EnvironmentListQuery["filter"];
  readonly cursor: Readonly<{ createdAt: number; id: string }> | null;
  readonly limit: number;
}

/** Scope and identity of one environment lookup. */
export interface EnvironmentDetailRequest {
  readonly id: string;
  readonly consumerId: string | null;
  readonly includeTopology: boolean;
}

/** Read port returning environment views validated by the data adapter. */
export interface EnvironmentReadStore {
  environmentPage(
    request: EnvironmentPageRequest,
  ): Promise<readonly EnvironmentView[]>;
  environmentDetail(
    request: EnvironmentDetailRequest,
  ): Promise<EnvironmentView | null>;
  environmentTicket(id: string): Promise<string | null>;
}

/** Provides environment reads over the caller's data adapter. */
export class EnvironmentQueries {
  /**
   * Receives the implementation of the environment read port.
   * @param store - Scoped environment facts and their Ticket relation.
   */
  public constructor(private readonly store: EnvironmentReadStore) {}

  /**
   * Reads the requested page, using the established allocation cursor.
   * @param consumerId - Restricts the read to a Ticket owner when present.
   * @param includeTopology - Includes management-only relationships when authorized.
   * @param query - List query accepted at the API boundary.
   * @returns Environment items and a resumable cursor.
   */
  public async environments(
    consumerId: string | null,
    includeTopology: boolean,
    query: EnvironmentListQuery,
  ): Promise<CursorPage<EnvironmentView>> {
    const cursor: EnvironmentPageRequest["cursor"] = cursorDecode(query.cursor);
    if (query.cursor && !cursor) throw new RangeError("Invalid page cursor");

    const limit: number = query.limit ?? 50;
    const rows: readonly EnvironmentView[] = await this.store.environmentPage({
      consumerId,
      includeTopology,
      filter: query.filter,
      cursor,
      limit: limit + 1,
    });
    const items: EnvironmentView[] = rows.slice(0, limit);
    const last: EnvironmentView | undefined =
      rows.length > limit ? items.at(-1) : undefined;
    return {
      items,
      nextCursor: last
        ? cursorEncode(Date.parse(last.createdAt), last.id)
        : null,
    };
  }

  /**
   * Looks up the same allocation across lease changes and release.
   * @param consumerId - Restricts the read to an owner when present.
   * @param includeTopology - Includes authorized topology fields.
   * @param id - Stable allocation identity.
   * @returns The scoped environment or null when unavailable.
   */
  public environment(
    consumerId: string | null,
    includeTopology: boolean,
    id: string,
  ): Promise<EnvironmentView | null> {
    return this.store.environmentDetail({ id, consumerId, includeTopology });
  }

  /**
   * Reads the exact Ticket relation required by management authorization.
   * @param id - Stable allocation identity.
   * @returns The associated Ticket identifier, if any.
   */
  public environmentTicket(id: string): Promise<string | null> {
    return this.store.environmentTicket(id);
  }
}
