import type { CursorPage } from "./common.js";
import type { ResourceEvent } from "./consumer.js";

/** Authorized scope and cursor for replaying resource history. */
export interface ResourceEventQuery {
  readonly after?: string | undefined;
  readonly limit?: number | undefined;
  readonly ticketId?: string | undefined;
}

/** Decoded persisted facts awaiting validation for delivery to a consumer. */
export interface ResourceEventFacts {
  readonly id: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly aggregateVersion: number;
  readonly eventType: string;
  readonly occurredAtMs: number;
  readonly payload: unknown;
}

/** Authoritative event records decoded by the persistence adapter. */
export interface ResourceEventSource {
  select(
    consumerId: string,
    after: string,
    ticketId: string | null,
    limit: number,
  ): Promise<readonly ResourceEventFacts[]>;
}

/** The resource event views used by snapshot and live HTTP delivery. */
export interface ResourceEventHistoryPort {
  page(
    consumerId: string,
    query: ResourceEventQuery,
  ): Promise<CursorPage<ResourceEvent>>;
  readAfter(
    consumerId: string,
    query: ResourceEventQuery,
  ): Promise<Iterable<ResourceEvent>>;
}
