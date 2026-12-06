import {
  ConsumerTicketSummaryPageSchema,
  ConsumerTicketViewSchema,
  TicketSummaryPageSchema,
  TicketViewSchema,
  type ConsumerTicketSummary,
  type CursorPage,
  type ConsumerTicketView,
  type TicketSummary,
  type TicketView,
} from "@hitchlet/contracts";
import type { Storage } from "../../persistence/index.js";
import {
  cursorDecode,
  cursorEncode,
  integer,
  isRecord,
  iso,
  json,
  projectLease,
  type ReadRow,
} from "../../persistence/read-projection.js";
import { SQLiteTicketReadStore } from "../storage/read-store.js";

type Row = ReadRow;
type TicketPageQuery = {
  cursor?: string | undefined;
  limit?: number | undefined;
  phase?: string | undefined;
};
type ConsumerState = Pick<ConsumerTicketView, "status" | "progress" | "reason">;
const deliveryFailures: ReadonlySet<TicketSummary["terminalReason"]> = new Set([
  "queue_timeout",
  "provision_timeout",
  "provision_failed",
  "unclaimed_timeout",
  "resource_lost",
]);

/**
 * Maps delivery and lease facts to the owner's lifecycle.
 * @param ticket - Owner-visible ticket facts from the durable record.
 * @param claimed - Whether first acceptance has committed.
 * @param usable - Whether the accepted lease is still active and current.
 * @param pendingReason - Optional scheduling reason the caller can act on.
 * @returns Consumer progress and reason for the current read.
 */
function consumerState(
  ticket: TicketSummary,
  claimed: boolean,
  usable: boolean,
  pendingReason?: string,
): ConsumerState {
  const reason = ticket.terminalReason ?? undefined;
  if (ticket.phase === "released") {
    return {
      status: deliveryFailures.has(ticket.terminalReason) ? "failed" : "closed",
      ...(reason ? { reason } : {}),
    };
  }
  if (
    ticket.phase === "releasing" ||
    (ticket.phase === "ready" && claimed && !usable)
  ) {
    return { status: "closing", ...(reason ? { reason } : {}) };
  }
  if (ticket.phase === "ready" && usable) return { status: "ready" };
  return {
    status: "pending",
    progress: ticket.phase === "queued" ? "queued" : "preparing",
    ...(pendingReason ? { reason: pendingReason } : {}),
  };
}

/**
 * Projects the original Ticket and its confirmed lease for a consumer.
 * @param ticket - The authorized persisted Ticket view.
 * @param now - Observation time used to check the confirmed deadline.
 * @returns The current consumer Ticket without advancing its lifecycle.
 */
export function consumerTicket(
  ticket: TicketView,
  now: number = Date.now(),
): ConsumerTicketView {
  const lease = ticket.lease;
  const expiresAt = lease?.expiresAt ?? null;
  const claimed = lease?.claimedAt != null;
  const usable =
    claimed &&
    lease?.state === "active" &&
    expiresAt !== null &&
    Date.parse(expiresAt) > now;
  const state = consumerState(
    ticket,
    claimed,
    usable,
    ticket.scheduling?.reasonCodes[0],
  );
  return ConsumerTicketViewSchema.parse({
    ...ticket,
    ...state,
    expiresAt: claimed ? expiresAt : null,
    environmentId: state.status === "pending" ? null : ticket.environmentId,
  });
}

/** Read-only, explicit public projections. Internal rows and secrets never escape this module. */
export class TicketQueries {
  private readonly store: SQLiteTicketReadStore;
  constructor(
    storage: Storage,
    private readonly now = Date.now,
  ) {
    this.store = new SQLiteTicketReadStore(storage);
  }

  async list(consumerId: string, query: TicketPageQuery) {
    const { rows, nextCursor } = await this.ticketPage(consumerId, query);
    return TicketSummaryPageSchema.parse({
      items: rows.map(summary),
      nextCursor,
    });
  }

  /**
   * Projects one owner page with current lease facts in the same read.
   * @param consumerId - Authenticated Ticket owner.
   * @param query - Page limit, filter and original cursor.
   * @returns The owner's current page and the next cursor if present.
   */
  async listConsumer(
    consumerId: string,
    query: TicketPageQuery,
  ): Promise<CursorPage<ConsumerTicketSummary>> {
    const { rows, nextCursor } = await this.ticketPage(consumerId, query);
    const now = this.now();
    const items = rows.map((row) => {
      const ticket = summary(row);
      const claimed = integer(row.claimed_at_ms) !== null;
      const expiresAt = integer(row.expires_at_ms);
      const usable =
        claimed &&
        row.lease_state === "active" &&
        expiresAt !== null &&
        expiresAt > now;
      return { ...ticket, ...consumerState(ticket, claimed, usable) };
    });
    return ConsumerTicketSummaryPageSchema.parse({ items, nextCursor });
  }

  private async ticketPage(consumerId: string, query: TicketPageQuery) {
    const cursor = cursorDecode(query.cursor);
    if (query.cursor && !cursor) throw new RangeError("Invalid page cursor");
    const limit = query.limit ?? 50;
    const rows = await this.store.ticketPage(
      consumerId,
      query.phase ?? null,
      cursor?.createdAt ?? null,
      cursor?.id ?? "",
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;
    const nextCursor = last
      ? cursorEncode(integer(last.created_at_ms)!, String(last.id))
      : null;
    return { rows: page, nextCursor };
  }

  async get(consumerId: string, ticketId: string): Promise<TicketView | null> {
    return this.project(await this.store.ticketDetail(ticketId, consumerId));
  }
  async getAny(ticketId: string): Promise<TicketView | null> {
    return this.project(await this.store.ticketDetail(ticketId));
  }
  private async project(row: Row | undefined): Promise<TicketView | null> {
    if (!row) return null;
    const summaryView = summary(row);
    const accepted = json(row.request_json);
    if (!accepted || typeof accepted !== "object")
      throw new Error("Ticket contract unavailable");
    const frozen = json(row.accepted_contract_json);
    const mode =
      isRecord(frozen) && isRecord(frozen.network)
        ? frozen.network.mode
        : undefined;
    const grants = await this.store.ticketGrants(String(row.id));
    const placement =
      row.machine_id === null
        ? null
        : {
            machineId: row.machine_id,
            nodeId: row.node_id,
            provider: row.backend_kind,
            architecture: row.architecture,
            imageArtifactId: row.image_artifact_id,
            ...(row.guest_os ? { guestOs: row.guest_os } : {}),
          };
    const pending =
      row.renewal_id === null
        ? null
        : {
            renewalId: row.renewal_id,
            proposedLeaseVersion: integer(row.renewal_version),
            proposedExpiresAt: iso(row.renewal_expires),
            lastConfirmedExpiresAt: iso(row.expires_at_ms),
            decisionDeadline: iso(row.renewal_deadline),
          };
    const reason = json(row.scheduling_reason_json);
    return TicketViewSchema.parse({
      ...summaryView,
      acceptedRequest: accepted,
      ...(["isolated_bridge", "isolated_vm", "trusted_nat"].includes(
        String(mode),
      )
        ? { networkMode: mode }
        : {}),
      pinnedProfileRevisions: {
        networkProfileRevisionId: row.network_profile_revision_id,
        storageProfileRevisionIds: grants.map(
          (grant) => grant.storage_profile_revision_id,
        ),
      },
      queueDeadline: iso(row.queue_deadline_ms),
      provisioningDeadline: iso(row.provision_deadline_ms),
      environmentId: row.environment_id,
      lease: projectLease(row),
      placement,
      health: health(
        row.phase,
        row.observed_health,
        row.observed_at_ms,
        this.now(),
      ),
      scheduling: {
        ...(isRecord(reason) && typeof reason.availability === "string"
          ? { availability: reason.availability }
          : {}),
        checkedAt: iso(isRecord(reason) ? reason.checkedAtMs : null),
        reasonCodes:
          isRecord(reason) &&
          Array.isArray(reason.reasonCodes) &&
          reason.reasonCodes.every((code) => typeof code === "string")
            ? reason.reasonCodes
            : isRecord(reason) && typeof reason.code === "string"
              ? [reason.code]
              : [],
        matchingNodeCount:
          isRecord(reason) &&
          Number.isSafeInteger(reason.matchingNodeCount) &&
          Number(reason.matchingNodeCount) >= 0
            ? reason.matchingNodeCount
            : 0,
        nextCheckAt: null,
      },
      renewalPending: pending,
      cleanupBlockedResources: cleanupBlockers(row.cleanup_blockers),
    });
  }
}

function health(phase: unknown, observed: unknown, at: unknown, now: number) {
  if (phase === "provisioning")
    return {
      state: "preparing" as const,
      observedAt: iso(at),
      reasonCodes: [],
    };
  const observedAt = iso(at);
  const timestamp = integer(at);
  if (
    phase !== "ready" ||
    timestamp === null ||
    timestamp > now ||
    now - timestamp > 30_000
  )
    return {
      state: "unknown" as const,
      observedAt,
      reasonCodes: [
        timestamp !== null && now - timestamp > 30_000
          ? "observation_stale"
          : "observation_unavailable",
      ],
    };
  const state =
    observed === "healthy" || observed === "degraded" || observed === "lost"
      ? observed
      : "unknown";
  return {
    state,
    observedAt,
    reasonCodes: state === "healthy" ? [] : [`node_${state}`],
  };
}
function cleanupBlockers(value: unknown) {
  const rows = json(value);
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((item) =>
    isRecord(item) &&
    typeof item.managedResourceId === "string" &&
    typeof item.kind === "string"
      ? [
          {
            managedResourceId: item.managedResourceId,
            kind: item.kind,
            reasonCodes: ["cleanup_blocked"],
            retainUntil: iso(item.retainUntilMs),
            nextCheckAt: null,
          },
        ]
      : [],
  );
}
function summary(row: Row): TicketSummary {
  return {
    id: String(row.id),
    consumerId: String(row.consumer_id),
    phase: String(row.phase) as TicketSummary["phase"],
    version: integer(row.version) ?? 1,
    pinnedImageVersionId: String(row.image_version_id),
    terminalReason: row.terminal_reason as TicketSummary["terminalReason"],
    cleanupStatus: String(row.cleanup_status) as TicketSummary["cleanupStatus"],
    createdAt: iso(row.created_at_ms)!,
    updatedAt: iso(row.updated_at_ms)!,
    readyAt: iso(row.ready_at_ms),
    releasedAt: iso(row.released_at_ms),
  };
}
