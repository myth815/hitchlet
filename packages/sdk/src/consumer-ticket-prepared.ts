import type {
  ConsumerTicketWriteOptions,
  Id,
  PreparedConsumerAcquireCommand,
  PreparedConsumerEndCommand,
} from "@hitchlet/contracts/public";
import { freezeDeep } from "./request.js";
import { ComputeClientError } from "./transport.js";

/** Original consumer Ticket writes persisted before submission. */
export type ConsumerWrite =
  | PreparedConsumerAcquireCommand
  | PreparedConsumerEndCommand;

/**
 * Save the exact command that is about to be sent.
 * @param command - The validated request and idempotency key.
 * @param onPrepared - The optional consumer persistence callback.
 * @returns The immutable command after successful persistence.
 */
export async function persistConsumerWrite<Command extends ConsumerWrite>(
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
