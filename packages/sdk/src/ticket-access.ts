import {
  AccessGrantSchema,
  PreparedTicketAccessSchema,
} from "@hitchlet/contracts";
import type {
  AccessGrant,
  ConsumerTicketView,
  Id,
  PreparedTicketAccess,
  TicketAccessOptions,
  TicketCapabilityClient,
} from "@hitchlet/contracts/public";
import { freezeDeep, randomKey } from "./request.js";
import { parseResponse } from "./response.js";
import { ComputeClientError, type HttpTransport } from "./transport.js";

/** Access material actions bound to the original Ticket generation. */
export interface TicketAccessActions {
  getAccess: TicketCapabilityClient["getAccess"];
  resumeAccess: TicketCapabilityClient["resumeAccess"];
}

/**
 * Bind access material issuance to the authenticated transport and Ticket reader.
 * @param http - Transport shared with the other Ticket capabilities.
 * @param readTicket - Authenticated reader for the original Ticket.
 * @returns Original generation access and replay actions.
 */
export function ticketAccess(
  http: HttpTransport,
  readTicket: (ticketId: Id) => Promise<ConsumerTicketView>,
): TicketAccessActions {
  const preparedAccess: Map<string, PreparedTicketAccess> = new Map<
    string,
    PreparedTicketAccess
  >();

  /**
   * Validates and freezes the original access command before exposing or sending it.
   * @param value - Command constructed by the SDK or restored by its caller.
   * @returns Immutable access intent for one Ticket generation.
   */
  function prepareAccess(value: unknown): PreparedTicketAccess {
    const parsed = PreparedTicketAccessSchema.safeParse(value);
    if (!parsed.success)
      throw new ComputeClientError({
        code: "INVALID_PREPARED_COMMAND",
        message: "The saved request is not an environment access command.",
        cause: parsed.error,
      });
    return freezeDeep(parsed.data);
  }

  /**
   * Prevents an existing key from being redirected to another Ticket or generation.
   * @param original - Existing assignment of the idempotency key.
   * @param ticketId - Ticket for this invocation.
   * @param generation - Original generation when replaying a fully formed command.
   * @param leaseId - Original Lease identity when supplied by a saved command.
   */
  function assertMatchingAccess(
    original: PreparedTicketAccess,
    ticketId: Id,
    generation?: number,
    leaseId?: Id,
  ): void {
    if (
      original.ticketId !== ticketId ||
      (generation !== undefined &&
        generation !== original.request.generation) ||
      (leaseId !== undefined &&
        original.leaseId !== undefined &&
        leaseId !== original.leaseId)
    )
      throw new ComputeClientError({
        code: "IDEMPOTENCY_KEY_CONFLICT",
        message:
          "This idempotency key is already bound to a different command.",
        recovery: {
          command: original,
          ticketId,
          idempotencyKey: original.idempotencyKey,
        },
      });
  }

  /**
   * Sends the immutable access request through the existing HTTP transport.
   * @param command - Current or restored durable access command.
   * @returns Access material returned by Hitchlet.
   */
  function sendAccess(command: PreparedTicketAccess): Promise<AccessGrant> {
    return http.request(
      `/v1/tickets/${encodeURIComponent(command.ticketId)}/access`,
      "POST",
      command.request,
      (value: unknown): AccessGrant => {
        const grant: AccessGrant = parseResponse(AccessGrantSchema, value);
        if (
          grant.ticketId !== command.ticketId ||
          grant.generation !== command.request.generation ||
          (command.leaseId !== undefined && grant.leaseId !== command.leaseId)
        ) {
          throw new ComputeClientError({
            code: "INVALID_RESPONSE",
            message:
              "The access grant does not match the original Ticket and Lease.",
            recovery: {
              command,
              ticketId: command.ticketId,
              idempotencyKey: command.idempotencyKey,
            },
          });
        }
        return grant;
      },
      { command, ticketId: command.ticketId, key: command.idempotencyKey },
    );
  }

  /**
   * Replays an access command using the originally persisted generation and key.
   * @param command - Durable access intent.
   * @returns Short-lived access material for that request.
   */
  async function resumeAccess(
    command: PreparedTicketAccess,
  ): Promise<AccessGrant> {
    const original: PreparedTicketAccess = prepareAccess(command);
    const existing: PreparedTicketAccess | undefined = preparedAccess.get(
      original.idempotencyKey,
    );
    if (existing) {
      assertMatchingAccess(
        existing,
        original.ticketId,
        original.request.generation,
        original.leaseId,
      );
      if (existing.leaseId !== undefined || original.leaseId === undefined)
        return sendAccess(existing);
    }
    preparedAccess.set(original.idempotencyKey, original);
    return sendAccess(original);
  }

  return {
    /**
     * Issues access to the consumer's current environment.
     * @param ticketId - Original Ticket to access.
     * @param options - Stable key and optional durable command persistence.
     * @returns Short-lived access material for the original generation.
     */
    getAccess: async (
      ticketId: Id,
      options: TicketAccessOptions = {},
    ): Promise<AccessGrant> => {
      const key: string = options.idempotencyKey ?? randomKey();
      const existing: PreparedTicketAccess | undefined =
        preparedAccess.get(key);
      if (existing) {
        assertMatchingAccess(existing, ticketId);
        return sendAccess(existing);
      }
      const current: ConsumerTicketView = await readTicket(ticketId);
      if (!current.lease)
        throw new ComputeClientError({
          code: "LEASE_NOT_FOUND",
          message: "Ticket has no lease to access.",
          recovery: { ticketId },
        });
      const command: PreparedTicketAccess = prepareAccess({
        schemaVersion: 1,
        kind: "access",
        idempotencyKey: key,
        ticketId,
        leaseId: current.lease.id,
        request: { generation: current.lease.generation },
      });
      try {
        await options.onPrepared?.(command);
      } catch (error: unknown) {
        throw new ComputeClientError({
          code: "PREPARED_COMMAND_SAVE_FAILED",
          message:
            "The prepared command was not sent because it could not be persisted.",
          retryable: true,
          recovery: { command, ticketId, idempotencyKey: key },
          cause: error,
        });
      }
      return resumeAccess(command);
    },
    resumeAccess,
  };
}
