import {
  AcquireDecisionSchema,
  ConsumerAcquireReceiptSchema,
  ConsumerTicketSummaryPageSchema,
  ConsumerTicketViewSchema,
  PreparedConsumerAcquireCommandSchema,
  PreparedConsumerEndCommandSchema,
  TicketListQuerySchema,
  acquireRequestHash,
} from "@hitchlet/contracts";
import type {
  AcquireDecision,
  AcquireRequest,
  ConsumerAcquireReceipt,
  ConsumerTicketSummary,
  ConsumerTicketView,
  ConsumerTicketWriteOptions,
  CursorPage,
  Id,
  PreparedConsumerAcquireCommand,
  PreparedConsumerEndCommand,
  TicketClient,
  TicketListQuery,
} from "@hitchlet/contracts/public";
import { parseResponse } from "./response.js";
import { freezeDeep, randomKey, readRequest } from "./request.js";
import { ComputeClientError, HttpTransport, queryString } from "./transport.js";

type ConsumerWrite =
  | PreparedConsumerAcquireCommand
  | PreparedConsumerEndCommand;

/**
 * Save the exact command that is about to be sent.
 * @param command - The validated request and idempotency key.
 * @param onPrepared - The optional consumer persistence callback.
 * @returns The immutable command after successful persistence.
 */
async function persist<Command extends ConsumerWrite>(
  command: Command,
  onPrepared: ConsumerTicketWriteOptions<Command>["onPrepared"],
): Promise<Command> {
  const ticketId: Id | null = command.kind === "end" ? command.ticketId : null;
  const immutable: Command = freezeDeep(command);
  try {
    await onPrepared?.(immutable);
  } catch (error) {
    throw new ComputeClientError({
      code: "PREPARED_COMMAND_SAVE_FAILED",
      message: "The prepared Ticket request could not be saved.",
      retryable: true,
      recovery: {
        command: immutable,
        ticketId,
        idempotencyKey: command.idempotencyKey,
      },
      cause: error,
    });
  }
  return immutable;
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
 * Verifies that a decision answers the prepared original application request.
 * @param decision - Response validated by the public decision schema.
 * @param command - Original prepared acquisition persisted before submission.
 * @param requestHash - Canonical fingerprint computed from that original request.
 * @returns The verified decision.
 */
function readDecision(
  decision: AcquireDecision,
  command: PreparedConsumerAcquireCommand,
  requestHash: string,
): AcquireDecision {
  if (decision.requestHash !== requestHash)
    throw new ComputeClientError({
      code: "INVALID_RESPONSE",
      message: "The acquisition decision does not match the original request.",
      recovery: {
        command,
        idempotencyKey: command.idempotencyKey,
      },
    });
  if (
    decision.outcome === "closed" &&
    (decision.reason === "withdrawn"
      ? decision.ticketId !== null || decision.cleanup !== undefined
      : decision.ticketId === null || decision.cleanup === undefined)
  )
    throw new ComputeClientError({
      code: "INVALID_RESPONSE",
      message:
        "The closed acquisition decision has inconsistent terminal facts.",
      recovery: {
        command,
        idempotencyKey: command.idempotencyKey,
      },
    });
  return decision;
}

/** The four ordinary operations on the same consumer Ticket resource. */
export class ConsumerTickets implements TicketClient {
  /**
   * Bind the consumer Ticket API to the client's authenticated transport.
   * @param http - The existing Hitchlet transport.
   */
  public constructor(private readonly http: HttpTransport) {}

  /**
   * Submit the original resource application.
   * @param request - The requested resources and lease preference.
   * @param options - An optional durable request key and persistence callback.
   * @returns The Ticket that was created or previously accepted.
   */
  public async acquire(
    request: AcquireRequest,
    options: ConsumerTicketWriteOptions<PreparedConsumerAcquireCommand> = {},
  ): Promise<ConsumerAcquireReceipt> {
    const command: PreparedConsumerAcquireCommand = await persist(
      readRequest(PreparedConsumerAcquireCommandSchema, {
        contract: "consumer",
        schemaVersion: 1,
        kind: "acquire",
        idempotencyKey: options.idempotencyKey ?? randomKey(),
        request,
      }),
      options.onPrepared,
    );
    const receipt: ConsumerAcquireReceipt = await this.http.request(
      "/v1/tickets",
      "POST",
      command.request,
      (value: unknown): ConsumerAcquireReceipt =>
        parseResponse(ConsumerAcquireReceiptSchema, value),
      { command, key: command.idempotencyKey, ticketContract: "consumer" },
    );
    if (receipt.idempotencyKey !== command.idempotencyKey) {
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message: "The receipt does not match the original application key.",
        recovery: { command, idempotencyKey: command.idempotencyKey },
      });
    }
    return receipt;
  }

  /**
   * Read the durable decision for the original application key without changing state.
   * @param prepared - Original prepared application persisted before submission.
   * @returns Accepted with the original Ticket, rejected, closed, or unknown when absent.
   */
  public async lookupAcquire(
    prepared: PreparedConsumerAcquireCommand,
  ): Promise<AcquireDecision> {
    const command: PreparedConsumerAcquireCommand = readRequest(
      PreparedConsumerAcquireCommandSchema,
      prepared,
    );
    const requestHash: string = acquireRequestHash(command.request, true);
    const decision: AcquireDecision = await this.http.request(
      `/v1/ticket-acquisitions/receipt${queryString({ requestHash })}`,
      "GET",
      undefined,
      (value: unknown): AcquireDecision =>
        parseResponse(AcquireDecisionSchema, value),
      {
        command,
        key: command.idempotencyKey,
        keyOnRead: true,
        ticketContract: "consumer",
      },
    );
    return readDecision(decision, command, requestHash);
  }

  /**
   * Seal an undecided original application key as closed or read its original decision.
   * @param prepared - Original prepared application persisted before submission.
   * @returns Accepted with the original Ticket, the original rejection, or the terminal closure.
   */
  public async withdrawAcquire(
    prepared: PreparedConsumerAcquireCommand,
  ): Promise<AcquireDecision> {
    const command: PreparedConsumerAcquireCommand = readRequest(
      PreparedConsumerAcquireCommandSchema,
      prepared,
    );
    const requestHash: string = acquireRequestHash(command.request, true);
    const decision: AcquireDecision = await this.http.request(
      "/v1/ticket-acquisitions/withdraw",
      "POST",
      command.request,
      (value: unknown): AcquireDecision =>
        parseResponse(AcquireDecisionSchema, value),
      { command, key: command.idempotencyKey, ticketContract: "consumer" },
    );
    const verified: AcquireDecision = readDecision(
      decision,
      command,
      requestHash,
    );
    if (verified.outcome === "unknown")
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message: "A withdrawal cannot return an unknown acquisition decision.",
        recovery: { command, idempotencyKey: command.idempotencyKey },
      });
    return verified;
  }

  /**
   * Read the progress of the original Ticket.
   * @param ticketId - The original Ticket ID.
   * @returns The current progress and verified handover information.
   */
  public get(ticketId: Id): Promise<ConsumerTicketView> {
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}`,
      "GET",
      undefined,
      (value: unknown): ConsumerTicketView => readTicket(value, ticketId),
      { ticketId, ticketContract: "consumer" },
    );
  }

  /**
   * Authorize Hitchlet to end the original Ticket and reclaim the environment.
   * @param ticketId - The original Ticket ID.
   * @param options - An optional durable request key and persistence callback.
   * @returns The current Ticket after the end request.
   */
  public async end(
    ticketId: Id,
    options: ConsumerTicketWriteOptions<PreparedConsumerEndCommand> = {},
  ): Promise<ConsumerTicketView> {
    const command: PreparedConsumerEndCommand = await persist(
      readRequest(PreparedConsumerEndCommandSchema, {
        contract: "consumer",
        schemaVersion: 1,
        kind: "end",
        ticketId,
        idempotencyKey: options.idempotencyKey ?? randomKey(),
        request: { desiredState: "closed" },
      }),
      options.onPrepared,
    );
    return this.http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}`,
      "PATCH",
      command.request,
      (value: unknown): ConsumerTicketView =>
        readTicket(value, ticketId, command),
      {
        command,
        ticketId,
        key: command.idempotencyKey,
        ticketContract: "consumer",
      },
    );
  }

  /**
   * List the Tickets owned by the current consumer.
   * @param query - Pagination and optional filters.
   * @returns A page of Tickets and the next cursor.
   */
  public list(
    query: TicketListQuery = {},
  ): Promise<CursorPage<ConsumerTicketSummary>> {
    const search: string = queryString(
      readRequest(TicketListQuerySchema, query),
    );
    return this.http.request(
      `/v1/tickets${search}`,
      "GET",
      undefined,
      (value: unknown): CursorPage<ConsumerTicketSummary> =>
        parseResponse(ConsumerTicketSummaryPageSchema, value),
      { ticketContract: "consumer" },
    );
  }
}
