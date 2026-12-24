import { PreparedTicketDelegationSchema } from "@hitchlet/contracts";
import type {
  Id,
  PreparedTicketDelegation,
  TicketDelegationClient,
  TicketDelegationRequest,
} from "@hitchlet/contracts/public";
import { freezeDeep, randomKey, readRequest } from "./request.js";
import { ComputeClientError } from "./transport.js";

/** Options accepted by the original parent-scoped grant request. */
export type TicketDelegationGrantOptions = NonNullable<
  Parameters<TicketDelegationClient["grant"]>[2]
>;

/**
 * Validate, freeze and persist the original delegation grant before submission.
 * @param parentTicketId - Parent Ticket held by the authenticated issuer.
 * @param request - Recipient and the child's resource application.
 * @param options - Optional durable request key and persistence callback.
 * @returns The immutable original grant command.
 */
export async function prepareTicketDelegation(
  parentTicketId: Id,
  request: TicketDelegationRequest,
  options: TicketDelegationGrantOptions = {},
): Promise<PreparedTicketDelegation> {
  const command: PreparedTicketDelegation = freezeDeep(
    readRequest(PreparedTicketDelegationSchema, {
      parentTicketId,
      idempotencyKey: options.idempotencyKey ?? randomKey(),
      request,
    }),
  );
  try {
    await options.onPrepared?.(command);
  } catch (error) {
    throw new ComputeClientError({
      code: "PREPARED_COMMAND_SAVE_FAILED",
      message: "The prepared Ticket delegation could not be saved.",
      retryable: true,
      recovery: {
        preparedDelegation: command,
        ticketId: command.parentTicketId,
        idempotencyKey: command.idempotencyKey,
      },
      cause: error,
    });
  }
  return command;
}
