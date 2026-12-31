import type { CursorPage, TicketSummary } from "@hitchlet/contracts";
import { TicketDetailFieldsSchema } from "@hitchlet/contracts/schemas";
import type {
  TicketDetailFacts,
  TicketCleanupBlockerFact,
  TicketListEntry,
  TicketPageRequest,
  TicketViewReader,
} from "@hitchlet/contracts/ticket-operations";
import type { Storage } from "../index.js";
import {
  cursorDecode,
  cursorEncode,
  integer,
  isRecord,
  iso,
  json,
  projectLease,
  type ReadRow as Row,
} from "../read-projection.js";
import { SQLiteTicketReadStore } from "./read-store.js";
import { unboundedQueueDeadlineMs } from "./queue-deadline.js";

/** Translates durable Ticket rows to the decoded query and lease facts. */
export class SQLiteTicketViewReader implements TicketViewReader {
  private readonly store: SQLiteTicketReadStore;

  constructor(storage: Storage) {
    this.store = new SQLiteTicketReadStore(storage);
  }

  async page(
    consumerId: string,
    query: TicketPageRequest,
  ): Promise<CursorPage<TicketListEntry>> {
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
    return {
      items: page.map((row): TicketListEntry => {
        const authorityUntilMs: number | null = integer(row.authority_until_ms);
        return {
          ticket: summary(row),
          lease: {
            claimedAtMs: integer(row.claimed_at_ms),
            expiresAtMs: integer(row.expires_at_ms),
            state: typeof row.lease_state === "string" ? row.lease_state : null,
            ...(authorityUntilMs === null ? {} : { authorityUntilMs }),
          },
        };
      }),
      nextCursor,
    };
  }

  async get(
    consumerId: string,
    ticketId: string,
  ): Promise<TicketDetailFacts | null> {
    return this.project(await this.store.ticketDetail(ticketId, consumerId));
  }
  async getAny(ticketId: string): Promise<TicketDetailFacts | null> {
    return this.project(await this.store.ticketDetail(ticketId));
  }
  private async project(
    row: Row | undefined,
  ): Promise<TicketDetailFacts | null> {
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
    const ticket: TicketDetailFacts["ticket"] = TicketDetailFieldsSchema.parse({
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
      queueDeadline:
        integer(row.queue_deadline_ms) === unboundedQueueDeadlineMs
          ? null
          : iso(row.queue_deadline_ms),
      provisioningDeadline: iso(row.provision_deadline_ms),
      environmentId: row.environment_id,
      lease: projectLease(row),
      placement,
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
      cleanupBlockedResources: [],
    });
    const authorityUntilMs: number | null = integer(row.authority_until_ms);
    const saveReceipt = json(row.save_receipt);
    return {
      ticket,
      ...(typeof row.save_operation_id === "string" || row.checkout_disks
        ? {
            storageReturn: {
              ...(typeof row.save_operation_id === "string"
                ? { saveOperationId: row.save_operation_id }
                : {}),
              ...(row.checkout_disks
                ? { checkoutDisks: json(row.checkout_disks) }
                : {}),
              ...(isRecord(saveReceipt) &&
              saveReceipt.operationId === row.save_operation_id
                ? { saveReceipt }
                : {}),
            },
          }
        : {}),
      ...(authorityUntilMs === null ? {} : { authorityUntilMs }),
      observation: {
        state:
          typeof row.observed_health === "string" ? row.observed_health : null,
        observedAtMs: integer(row.observed_at_ms),
      },
      cleanupBlockers: cleanupBlockerFacts(row.cleanup_blockers),
    };
  }
}

function cleanupBlockerFacts(value: unknown): TicketCleanupBlockerFact[] {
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
            retainUntilMs: integer(item.retainUntilMs),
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
