import {
  TicketDelegationEntrySchema,
  TicketDelegationReceiptSchema,
} from "@hitchlet/contracts";
import type {
  Id,
  TicketDelegationClient,
  TicketDelegationEntry,
} from "@hitchlet/contracts/public";
import { readRequest } from "./request.js";
import { parseResponse } from "./response.js";
import { ticketDelegationPath } from "./ticket-delegation-path.js";
import { ComputeClientError, type HttpTransport } from "./transport.js";

/** Issued child relationship discovery and recall under the original parent. */
export interface TicketDelegationRelationshipsActions {
  list: TicketDelegationClient["list"];
  recall: TicketDelegationClient["recall"];
}

const parentIdSchema = TicketDelegationReceiptSchema.shape.parentTicketId;
const childIdSchema = TicketDelegationEntrySchema.shape.ticketId;
const entryListSchema = TicketDelegationEntrySchema.array();

/**
 * Bind relationship list and recall actions to the authenticated transport.
 * @param http - Hitchlet transport used by the consumer.
 * @returns Direct child list and recall actions under the original parent.
 */
export function ticketDelegationRelationships(
  http: HttpTransport,
): TicketDelegationRelationshipsActions {
  return {
    /**
     * Read the child relationships issued by the authenticated holder.
     * @param parentTicketId - Parent Ticket held by the authenticated issuer.
     * @returns Direct children and their current phases.
     */
    list: async (
      parentTicketId: Id,
    ): Promise<readonly TicketDelegationEntry[]> => {
      const parent: Id = readRequest(parentIdSchema, parentTicketId);
      return http.request(
        ticketDelegationPath(parent),
        "GET",
        undefined,
        (value: unknown): TicketDelegationEntry[] =>
          parseResponse(entryListSchema, value),
        { ticketId: parent },
      );
    },

    /**
     * Recall a directly issued child and start return of its descendant environments.
     * @param parentTicketId - Parent Ticket held by the authenticated issuer.
     * @param ticketId - Direct child Ticket to recall.
     * @returns The child's recorded relationship and current phase.
     */
    recall: async (
      parentTicketId: Id,
      ticketId: Id,
    ): Promise<TicketDelegationEntry> => {
      const parent: Id = readRequest(parentIdSchema, parentTicketId);
      const child: Id = readRequest(childIdSchema, ticketId);
      const relationship: TicketDelegationEntry = await http.request(
        `${ticketDelegationPath(parent)}/${encodeURIComponent(child)}`,
        "DELETE",
        undefined,
        (value: unknown): TicketDelegationEntry =>
          parseResponse(TicketDelegationEntrySchema, value),
        { ticketId: child },
      );
      if (relationship.ticketId !== child) {
        throw new ComputeClientError({
          code: "INVALID_RESPONSE",
          message: "The server returned a different child Ticket.",
          recovery: { ticketId: child },
        });
      }
      return relationship;
    },
  };
}
