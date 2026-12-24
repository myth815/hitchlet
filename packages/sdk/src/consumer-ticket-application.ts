import {
  AcquireDecisionSchema,
  ConsumerAcquireReceiptSchema,
  PreparedConsumerAcquireCommandSchema,
  acquireRequestHash,
} from "@hitchlet/contracts";
import type {
  AcquireDecision,
  AcquireRequest,
  ConsumerAcquireReceipt,
  ConsumerTicketWriteOptions,
  PreparedConsumerAcquireCommand,
  TicketClient,
} from "@hitchlet/contracts/public";
import { persistConsumerWrite } from "./consumer-ticket-prepared.js";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import { ComputeClientError, HttpTransport, queryString } from "./transport.js";

/** Original consumer application, decision lookup and withdrawal actions. */
export interface ConsumerTicketApplicationActions {
  acquire: TicketClient["acquire"];
  lookupAcquire: TicketClient["lookupAcquire"];
  withdrawAcquire: TicketClient["withdrawAcquire"];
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

/**
 * Bind the original application actions to the authenticated transport.
 * @param http - Transport shared with the consumer Ticket operations.
 * @returns Request, decision lookup and withdrawal actions.
 */
export function consumerTicketApplication(
  http: HttpTransport,
): ConsumerTicketApplicationActions {
  return {
    acquire: async (
      request: AcquireRequest,
      options: ConsumerTicketWriteOptions<PreparedConsumerAcquireCommand> = {},
    ): Promise<ConsumerAcquireReceipt> => {
      const command: PreparedConsumerAcquireCommand =
        await persistConsumerWrite(
          readRequest(PreparedConsumerAcquireCommandSchema, {
            contract: "consumer",
            schemaVersion: 1,
            kind: "acquire",
            idempotencyKey: options.idempotencyKey ?? randomKey(),
            request,
          }),
          options.onPrepared,
        );
      const receipt: ConsumerAcquireReceipt = await http.request(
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
    },
    lookupAcquire: async (
      prepared: PreparedConsumerAcquireCommand,
    ): Promise<AcquireDecision> => {
      const command: PreparedConsumerAcquireCommand = readRequest(
        PreparedConsumerAcquireCommandSchema,
        prepared,
      );
      const requestHash: string = acquireRequestHash(command.request, true);
      const decision: AcquireDecision = await http.request(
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
    },
    withdrawAcquire: async (
      prepared: PreparedConsumerAcquireCommand,
    ): Promise<AcquireDecision> => {
      const command: PreparedConsumerAcquireCommand = readRequest(
        PreparedConsumerAcquireCommandSchema,
        prepared,
      );
      const requestHash: string = acquireRequestHash(command.request, true);
      const decision: AcquireDecision = await http.request(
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
          message:
            "A withdrawal cannot return an unknown acquisition decision.",
          recovery: { command, idempotencyKey: command.idempotencyKey },
        });
      return verified;
    },
  };
}
