import {
  PreparedTicketDelegationSchema,
  TicketDelegationEntrySchema,
  TicketDelegationReceiptSchema,
} from "@hitchlet/contracts";
import type {
  Id,
  PreparedTicketDelegation,
  TicketDelegationClient,
  TicketDelegationEntry,
  TicketDelegationReceipt,
  TicketDelegationRequest,
} from "@hitchlet/contracts/public";
import { freezeDeep, randomKey, readRequest } from "./request.js";
import { parseResponse } from "./response.js";
import { ComputeClientError, type HttpTransport } from "./transport.js";

type GrantOptions = NonNullable<Parameters<TicketDelegationClient["grant"]>[2]>;

const parentIdSchema = TicketDelegationReceiptSchema.shape.parentTicketId;
const childIdSchema = TicketDelegationEntrySchema.shape.ticketId;
const entryListSchema = TicketDelegationEntrySchema.array();

/** Actions a Ticket holder can take on the grants they issue. */
export class TicketDelegations implements TicketDelegationClient {
  /**
   * Bind the issuer operations to the client's authenticated transport.
   * @param http - Hitchlet transport used by the consumer.
   */
  public constructor(private readonly http: HttpTransport) {}

  /**
   * Grant an environment to a named consumer under the given parent.
   * @param parentTicketId - Parent Ticket held by the authenticated issuer.
   * @param request - Recipient and the child's resource application.
   * @param options - Optional durable request key and persistence callback.
   * @returns Receipt identifying the child created or replayed.
   * @remarks After an unknown result, retry with the original parent, request, and key.
   */
  public async grant(
    parentTicketId: Id,
    request: TicketDelegationRequest,
    options: GrantOptions = {},
  ): Promise<TicketDelegationReceipt> {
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
    const receipt: TicketDelegationReceipt = await this.http.request(
      this.path(command.parentTicketId),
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
        message: "The delegation receipt does not match the original request.",
        recovery: {
          preparedDelegation: command,
          ticketId: command.parentTicketId,
          idempotencyKey: command.idempotencyKey,
        },
      });
    }
    return receipt;
  }

  /**
   * Read the child relationships issued by the authenticated holder.
   * @param parentTicketId - Parent Ticket held by the authenticated issuer.
   * @returns Direct children and their current phases.
   */
  public async list(
    parentTicketId: Id,
  ): Promise<readonly TicketDelegationEntry[]> {
    const parent: Id = readRequest(parentIdSchema, parentTicketId);
    return this.http.request(
      this.path(parent),
      "GET",
      undefined,
      (value: unknown): TicketDelegationEntry[] =>
        parseResponse(entryListSchema, value),
      { ticketId: parent },
    );
  }

  /**
   * Recall a directly issued child and start return of its descendant environments.
   * @param parentTicketId - Parent Ticket held by the authenticated issuer.
   * @param ticketId - Direct child Ticket to recall.
   * @returns The child's recorded relationship and current phase.
   */
  public async recall(
    parentTicketId: Id,
    ticketId: Id,
  ): Promise<TicketDelegationEntry> {
    const parent: Id = readRequest(parentIdSchema, parentTicketId);
    const child: Id = readRequest(childIdSchema, ticketId);
    const relationship: TicketDelegationEntry = await this.http.request(
      `${this.path(parent)}/${encodeURIComponent(child)}`,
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
  }

  /**
   * Address the collection under a specific parent Ticket.
   * @param parentTicketId - Validated parent Ticket ID.
   * @returns The collection's relative API path.
   */
  private path(parentTicketId: Id): string {
    return `/v1/tickets/${encodeURIComponent(parentTicketId)}/delegations`;
  }
}
