import {
  VsCodeMountReceiptSchema,
  VsCodeMountRequestSchema,
} from "@hitchlet/contracts";
import type { FastifyInstance } from "fastify";
import { apiError, parseInput } from "../../entrypoints/http/requests.js";
import type { IdentifyRequest } from "../../identity/index.js";
import {
  ToolMountUnconfirmed,
  type VsCodeTools,
} from "../activations/foundation-vscode-tools.js";

/**
 * Registers the lease-scoped VS Code binding endpoint.
 * @param app - HTTP server carrying the normal authentication and storage hooks.
 * @param identify - Existing authentication and write-authorization entry point.
 * @param vsCodeTools - Runtime-backed tool capability, when configured.
 * @param recoveryState - Current controller recovery status.
 */
export function registerVsCodeRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  vsCodeTools: VsCodeTools | undefined,
  recoveryState: (() => "ready" | "recovering" | "unavailable") | undefined,
): void {
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/tools/vscode",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if ((recoveryState?.() ?? "ready") !== "ready")
        return reply
          .code(503)
          .send(apiError(request.id, "recovery_in_progress", true));
      if (!vsCodeTools)
        return reply
          .code(409)
          .send(apiError(request.id, "tool_pack_unsupported", false));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const body = parseInput(VsCodeMountRequestSchema, request.body);
      try {
        const receipt = await vsCodeTools.mount(
          actor.consumerId,
          request.params.ticketId,
          key,
          body,
        );
        return reply
          .header("Cache-Control", "no-store")
          .send(VsCodeMountReceiptSchema.parse(receipt));
      } catch (error: unknown) {
        if (!(error instanceof ToolMountUnconfirmed)) throw error;
        request.log.warn(
          {
            causeName:
              error.cause instanceof Error ? error.cause.name : "unknown",
          },
          "runtime tool mount unconfirmed",
        );
        return reply
          .code(503)
          .send(apiError(request.id, "tool_pack_mount_unconfirmed", true));
      }
    },
  );
}
