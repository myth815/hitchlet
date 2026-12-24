import { TicketDelegationReceiptSchema } from "@hitchlet/contracts";
import type {
  Id,
  TicketDelegationClient,
  TicketDelegationReceipt,
  TicketDelegationRequest,
} from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import {
  prepareTicketDelegation,
  type TicketDelegationGrantOptions,
} from "./ticket-delegation-prepared.js";
import { ticketDelegationPath } from "./ticket-delegation-path.js";
import { ComputeClientError, type HttpTransport } from "./transport.js";

/** Grant action issuing a child environment under the original parent Ticket. */
export interface TicketDelegationGrantActions {
  grant: TicketDelegationClient["grant"];
}

/**
 * Bind the grant action to the authenticated transport.
 * @param http - Hitchlet transport used by the consumer.
 * @returns Keyed grant action with receipt identity validation.
 */
export function ticketDelegationGrant(
  http: HttpTransport,
): TicketDelegationGrantActions {
  return {
    /**
     * Grant an environment to a named consumer under the given parent.
     * @param parentTicketId - Parent Ticket held by the authenticated issuer.
     * @param request - Recipient and the child's resource application.
     * @param options - Optional durable request key and persistence callback.
     * @returns Receipt identifying the child created or replayed.
     */
    grant: async (
      parentTicketId: Id,
      request: TicketDelegationRequest,
      options: TicketDelegationGrantOptions = {},
    ): Promise<TicketDelegationReceipt> => {
      const command = await prepareTicketDelegation(
        parentTicketId,
        request,
        options,
      );
      const receipt: TicketDelegationReceipt = await http.request(
        ticketDelegationPath(command.parentTicketId),
        "POST",
        command.request,
        (value: unknown): TicketDelegationReceipt =>
          parseResponse(TicketDelegationReceiptSchema, value),
        {
          preparedDelegation: command,
          ticketId: command.parentTicketId,
          key: command.idempotencyKey,
        },
      );
      if (
        receipt.parentTicketId !== command.parentTicketId ||
        receipt.idempotencyKey !== command.idempotencyKey ||
        receipt.ticketId === command.parentTicketId
      ) {
        throw new ComputeClientError({
          code: "INVALID_RESPONSE",
          message:
            "The delegation receipt does not match the original request.",
          recovery: {
            preparedDelegation: command,
            ticketId: command.parentTicketId,
            idempotencyKey: command.idempotencyKey,
          },
        });
      }
      return receipt;
    },
  };
}
