import {
  ConsoleCommandSchema,
  ConsoleCredentialRequestSchema,
  ConsoleCredentialViewSchema,
  ConsoleResultSchema,
  type ConsoleCommand,
} from "@hitchlet/contracts";
import type { Id, TicketCapabilityClient } from "@hitchlet/contracts/public";
import { readRequest } from "./request.js";
import { parseResponse } from "./response.js";
import { HttpTransport } from "./transport.js";

/** Console credential and command actions for the original environment. */
export interface TicketConsoleActions {
  prepareConsoleCredentials: TicketCapabilityClient["prepareConsoleCredentials"];
  getConsoleCredentials: TicketCapabilityClient["getConsoleCredentials"];
  console: TicketCapabilityClient["console"];
}

/**
 * Bind console actions to the authenticated transport.
 * @param http - Transport shared with the other Ticket capabilities.
 * @returns One-time credential and bounded command actions.
 */
export function ticketConsole(http: HttpTransport): TicketConsoleActions {
  return {
    prepareConsoleCredentials: async (
      ticketId: Id,
      generation: number,
      options: { idempotencyKey: string },
    ) => {
      const body = readRequest(ConsoleCredentialRequestSchema, { generation });
      return http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/console-credentials`,
        "POST",
        body,
        (v) => parseResponse(ConsoleCredentialViewSchema, v),
        { ticketId, key: options.idempotencyKey },
      );
    },
    getConsoleCredentials: async (ticketId: Id, generation: number) => {
      const checked = readRequest(ConsoleCredentialRequestSchema, {
        generation,
      });
      return http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/console-credentials?generation=${checked.generation}`,
        "GET",
        undefined,
        (v) => parseResponse(ConsoleCredentialViewSchema, v),
        { ticketId },
      );
    },
    console: async (ticketId: Id, command: ConsoleCommand) => {
      const body = readRequest(ConsoleCommandSchema, command);
      return http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/console`,
        "POST",
        body,
        (v) => parseResponse(ConsoleResultSchema, v),
        { ticketId, key: body.commandId },
      );
    },
  };
}
