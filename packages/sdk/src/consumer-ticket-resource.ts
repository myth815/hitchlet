import {
  ConsumerTicketSummaryPageSchema,
  ConsumerTicketViewSchema,
  PreparedConsumerEndCommandSchema,
  TicketListQuerySchema,
} from "@hitchlet/contracts";
import type {
  ConsumerTicketSummary,
  ConsumerTicketView,
  ConsumerTicketEndOptions,
  CursorPage,
  Id,
  PreparedConsumerEndCommand,
  TicketClient,
  TicketListQuery,
} from "@hitchlet/contracts/public";
import { persistConsumerWrite } from "./consumer-ticket-prepared.js";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import { ComputeClientError, HttpTransport, queryString } from "./transport.js";

/** Queries and early end actions on the original consumer Ticket resource. */
export interface ConsumerTicketResourceActions {
  get: TicketClient["get"];
  end: TicketClient["end"];
  list: TicketClient["list"];
}

/**
 * Validate the returned Ticket and its identity.
 * @param value - The response from Hitchlet.
 * @param ticketId - The Ticket requested by the consumer.
 * @param command - The original end command when this reads its write response.
 * @returns The validated current Ticket.
 */
function readTicket(
  value: unknown,
  ticketId: Id,
  command?: PreparedConsumerEndCommand,
): ConsumerTicketView {
  const ticket: ConsumerTicketView = parseResponse(
    ConsumerTicketViewSchema,
    value,
  );
  if (ticket.id !== ticketId) {
    throw new ComputeClientError({
      code: "INVALID_RESPONSE",
      message: "The server returned a different Ticket.",
      recovery: {
        ticketId,
        ...(command === undefined
          ? {}
          : { command, idempotencyKey: command.idempotencyKey }),
      },
    });
  }
  return ticket;
}

/**
 * Bind the original Ticket query and end actions to the authenticated transport.
 * @param http - Transport shared with the consumer Ticket operations.
 * @returns Current Ticket read, early end and list actions.
 */
export function consumerTicketResource(
  http: HttpTransport,
): ConsumerTicketResourceActions {
  return {
    get: (ticketId: Id): Promise<ConsumerTicketView> =>
      http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}`,
        "GET",
        undefined,
        (value: unknown): ConsumerTicketView => readTicket(value, ticketId),
        { ticketId },
      ),
    end: async (
      ticketId: Id,
      options: ConsumerTicketEndOptions = {},
    ): Promise<ConsumerTicketView> => {
      const command: PreparedConsumerEndCommand = await persistConsumerWrite(
        readRequest(PreparedConsumerEndCommandSchema, {
          contract: "consumer",
          schemaVersion: 1,
          kind: "end",
          ticketId,
          idempotencyKey: options.idempotencyKey ?? randomKey(),
          request: {
            desiredState: "closed",
            ...(options.workspace === undefined
              ? {}
              : { workspace: options.workspace }),
          },
        }),
        options.onPrepared,
      );
      return http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}`,
        "PATCH",
        command.request,
        (value: unknown): ConsumerTicketView =>
          readTicket(value, ticketId, command),
        {
          command,
          ticketId,
          key: command.idempotencyKey,
        },
      );
    },
    list: (
      query: TicketListQuery = {},
    ): Promise<CursorPage<ConsumerTicketSummary>> => {
      const search: string = queryString(
        readRequest(TicketListQuerySchema, query),
      );
      return http.request(
        `/v1/tickets${search}`,
        "GET",
        undefined,
        (value: unknown): CursorPage<ConsumerTicketSummary> =>
          parseResponse(ConsumerTicketSummaryPageSchema, value),
      );
    },
  };
}
