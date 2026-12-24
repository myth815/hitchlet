import {
  ExactToolPackUnmountRequestSchema,
  ExactToolPackUnmountReceiptSchema,
  ToolPackIdSchema,
  ToolPackMountRequestSchema,
  ToolPackMountReceiptSchema,
  ToolPackUnmountReceiptSchema,
  ToolPackUnmountRequestSchema,
} from "@hitchlet/contracts";
import type {
  ExactToolPackUnmountReceipt,
  ExactToolPackUnmountRequest,
  Id,
  ToolPackMountReceipt,
  ToolPackMountRequest,
  ToolPackUnmountReceipt,
  ToolPackUnmountRequest,
} from "@hitchlet/contracts/public";
import { readRequest } from "./request.js";
import { parseResponse } from "./response.js";
import { ComputeClientError, HttpTransport } from "./transport.js";

/** Tool-pack mount and unmount capabilities for the original lease generation. */
export interface TicketToolsActions {
  mountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackMountRequest,
    options: { readonly idempotencyKey: string },
  ): Promise<ToolPackMountReceipt>;
  unmountToolPack(
    ticketId: Id,
    toolId: string,
    request: ToolPackUnmountRequest | ExactToolPackUnmountRequest,
    options?: { readonly idempotencyKey: string },
  ): Promise<ToolPackUnmountReceipt | ExactToolPackUnmountReceipt>;
}

/**
 * Bind tool-pack actions to the authenticated transport.
 * @param http - Transport shared with the other Ticket capabilities.
 * @returns Verified mount and unmount actions.
 */
export function ticketTools(http: HttpTransport): TicketToolsActions {
  /**
   * Detaches the exact mount identified by its receipt.
   * @param ticketId - Original Ticket identity.
   * @param toolId - Registered package name.
   * @param request - Stored mount receipt identity.
   * @returns Verified read-only detachment receipt.
   */
  async function unmountExactToolPack(
    ticketId: Id,
    toolId: string,
    request: ExactToolPackUnmountRequest,
  ): Promise<ExactToolPackUnmountReceipt> {
    const selected = readRequest(ToolPackIdSchema, toolId);
    const body = readRequest(ExactToolPackUnmountRequestSchema, request);
    const query = new URLSearchParams({
      leaseId: body.leaseId,
      generation: String(body.generation),
      operationId: body.operationId,
    });
    const receipt = await http.request(
      `/v1/tickets/${encodeURIComponent(ticketId)}/tool-packs/${encodeURIComponent(selected)}?${query}`,
      "DELETE",
      undefined,
      (value) => parseResponse(ExactToolPackUnmountReceiptSchema, value),
      { ticketId },
    );
    if (
      receipt.ticketId !== ticketId ||
      receipt.toolId !== selected ||
      receipt.leaseId !== body.leaseId ||
      receipt.generation !== body.generation ||
      receipt.operationId !== body.operationId
    ) {
      throw new ComputeClientError({
        code: "INVALID_RESPONSE",
        message: "Tool pack unmount receipt does not match the selected mount.",
        recovery: { ticketId },
      });
    }
    return receipt;
  }

  return {
    /**
     * Mounts the selected registered package within the original Lease.
     * @param ticketId - Original Ticket identity.
     * @param toolId - Registered package name.
     * @param request - Original Lease and generation.
     * @param options - Durable mount replay key.
     * @returns Verified read-only attachment for the requested subject.
     */
    mountToolPack: async (
      ticketId: Id,
      toolId: string,
      request: ToolPackMountRequest,
      options: { readonly idempotencyKey: string },
    ): Promise<ToolPackMountReceipt> => {
      const selected = readRequest(ToolPackIdSchema, toolId);
      const body = readRequest(ToolPackMountRequestSchema, request);
      const receipt = await http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/tool-packs/${encodeURIComponent(selected)}`,
        "POST",
        body,
        (value) => parseResponse(ToolPackMountReceiptSchema, value),
        { ticketId, key: options.idempotencyKey },
      );
      if (
        receipt.ticketId !== ticketId ||
        receipt.toolId !== selected ||
        receipt.leaseId !== body.leaseId ||
        receipt.generation !== body.generation
      ) {
        throw new ComputeClientError({
          code: "INVALID_RESPONSE",
          message:
            "Tool pack receipt does not match the requested Lease and package.",
        });
      }
      return receipt;
    },
    unmountToolPack: async (
      ticketId: Id,
      toolId: string,
      request: ToolPackUnmountRequest | ExactToolPackUnmountRequest,
      options?: { readonly idempotencyKey: string },
    ): Promise<ToolPackUnmountReceipt | ExactToolPackUnmountReceipt> => {
      if ("operationId" in request)
        return unmountExactToolPack(ticketId, toolId, request);
      if (!options)
        throw new ComputeClientError({
          code: "invalid_request",
          message: "The original unmount key is required.",
        });
      const selected = readRequest(ToolPackIdSchema, toolId);
      const body = readRequest(ToolPackUnmountRequestSchema, request);
      const receipt = await http.request(
        `/v1/tickets/${encodeURIComponent(ticketId)}/tool-packs/${encodeURIComponent(selected)}`,
        "DELETE",
        body,
        (value) => parseResponse(ToolPackUnmountReceiptSchema, value),
        { ticketId, key: options.idempotencyKey },
      );
      if (
        receipt.ticketId !== ticketId ||
        receipt.toolId !== selected ||
        receipt.leaseId !== body.leaseId ||
        receipt.generation !== body.generation ||
        receipt.mountOperationId !== body.mountOperationId
      ) {
        throw new ComputeClientError({
          code: "INVALID_RESPONSE",
          message: "Tool unmount receipt does not match the original mount.",
        });
      }
      return receipt;
    },
  };
}
