import {
  LeaseMemoryExpansionRequestSchema,
  LeaseMemoryExpansionReceiptSchema,
} from "@hitchlet/contracts";
import type {
  Id,
  LeaseMemoryExpansionReceipt,
  LeaseMemoryExpansionRequest,
  TicketCapabilityClient,
} from "@hitchlet/contracts/public";
import { readRequest, randomKey } from "./request.js";
import { parseResponse } from "./response.js";
import { ComputeClientError, HttpTransport } from "./transport.js";

/** Lease memory expansion action for the original environment. */
export interface TicketMemoryActions {
  expandMemory: TicketCapabilityClient["expandMemory"];
}

/**
 * Bind memory expansion to the authenticated transport.
 * @param http - Transport shared with the other Ticket capabilities.
 * @returns Memory expansion action for the original lease.
 */
export function ticketMemory(http: HttpTransport): TicketMemoryActions {
  return {
    /** Grows the leased memory without replacing the workload. */
    expandMemory: async (
      ticketId: Id,
      request: LeaseMemoryExpansionRequest,
    ): Promise<LeaseMemoryExpansionReceipt> => {
      const input = readRequest(LeaseMemoryExpansionRequestSchema, request);
      const receipt = await http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/memory`,
        "PUT",
        input,
        (value) => parseResponse(LeaseMemoryExpansionReceiptSchema, value),
        { ticketId, key: randomKey() },
      );
      if (
        receipt.ticketId !== ticketId ||
        receipt.leaseId !== input.leaseId ||
        receipt.generation !== input.generation ||
        receipt.memoryMiB < input.memoryMiB
      ) {
        throw new ComputeClientError({
          code: "INVALID_RESPONSE",
          message:
            "Memory expansion receipt does not match the selected lease.",
          recovery: { ticketId },
        });
      }
      return receipt;
    },
  };
}
