import {
  ExactToolPackUnmountRequestSchema,
  ExactToolPackUnmountReceiptSchema,
  ToolPackIdSchema,
  ToolPackMountReceiptSchema,
  ToolPackMountRequestSchema,
  ToolPackUnmountRequestSchema,
  ToolPackUnmountReceiptSchema,
} from "@hitchlet/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { apiError, parseInput } from "./requests.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import {
  ToolMountUnconfirmed,
  ToolUnmountUnconfirmed,
  type ToolPackActivations,
} from "@hitchlet/tooling";

type MountRoute = { Params: { ticketId: string; toolId: string } };

const exactUnmountQuery = ExactToolPackUnmountRequestSchema.extend({
  generation: z
    .string()
    .regex(/^[1-9][0-9]*$/u)
    .transform(Number)
    .pipe(ExactToolPackUnmountRequestSchema.shape.generation),
});

/**
 * Registers the consumer endpoint for verified mounts.
 * @param app - HTTP server with the normal authentication and storage hooks.
 * @param identify - Authentication and write-authorization entry point.
 * @param tools - Registered mount workflow when a Runtime is configured.
 * @param recoveryState - Current controller recovery status.
 */
export function registerToolPackRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  tools: ToolPackActivations | undefined,
  recoveryState: (() => "ready" | "recovering" | "unavailable") | undefined,
): void {
  /**
   * Authorizes and attaches a registered pack to the asserted Lease.
   * @param request - Original Ticket, registered pack, Lease and replay key.
   * @param reply - Serving response.
   * @returns Verified mount or a recoverable failure for the same operation.
   */
  async function handle(
    request: FastifyRequest<MountRoute>,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const actor = await identify(request, true);
    if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
      return reply.code(403).send(apiError(request.id, "forbidden", false));
    if ((recoveryState?.() ?? "ready") !== "ready")
      return reply
        .code(503)
        .send(apiError(request.id, "recovery_in_progress", true));
    if (!tools)
      return reply
        .code(409)
        .send(apiError(request.id, "tool_pack_unsupported", false));
    const ticketId = parseInput(z.string().uuid(), request.params.ticketId);
    const toolId = parseInput(ToolPackIdSchema, request.params.toolId);
    try {
      if (request.method === "DELETE" && request.body === undefined) {
        const { operationId, leaseId, generation } = parseInput(
          exactUnmountQuery,
          request.query,
        );
        const receipt = await tools.unmount(
          actor.consumerId,
          ticketId,
          toolId,
          undefined,
          {
            leaseId,
            generation,
            mountOperationId: operationId,
          },
        );
        return reply.header("Cache-Control", "no-store").send(
          ExactToolPackUnmountReceiptSchema.parse({
            ticketId: receipt.ticketId,
            toolId: receipt.toolId,
            leaseId: receipt.leaseId,
            generation: receipt.generation,
            operationId: receipt.mountOperationId,
            status: receipt.status,
          }),
        );
      }
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      if (request.method === "DELETE") {
        const receipt = await tools.unmount(
          actor.consumerId,
          ticketId,
          toolId,
          key,
          parseInput(ToolPackUnmountRequestSchema, request.body),
        );
        return reply
          .header("Cache-Control", "no-store")
          .send(ToolPackUnmountReceiptSchema.parse(receipt));
      }
      const body = parseInput(ToolPackMountRequestSchema, request.body);
      const receipt = await tools.mount(
        actor.consumerId,
        ticketId,
        toolId,
        key,
        body,
      );
      return reply
        .header("Cache-Control", "no-store")
        .send(ToolPackMountReceiptSchema.parse(receipt));
    } catch (error: unknown) {
      if (
        !(
          error instanceof ToolMountUnconfirmed ||
          error instanceof ToolUnmountUnconfirmed
        )
      )
        throw error;
      request.log.warn(
        {
          causeName:
            error.cause instanceof Error ? error.cause.name : "unknown",
        },
        error.message,
      );
      return reply
        .code(503)
        .send(
          apiError(
            request.id,
            error instanceof ToolUnmountUnconfirmed
              ? "tool_pack_unmount_unconfirmed"
              : "tool_pack_mount_unconfirmed",
            true,
          ),
        );
    }
  }

  app.post<MountRoute>("/v1/tickets/:ticketId/tool-packs/:toolId", handle);
  app.delete<MountRoute>("/v1/tickets/:ticketId/tool-packs/:toolId", handle);
}
