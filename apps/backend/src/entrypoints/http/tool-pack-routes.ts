import {
  ToolPackIdSchema,
  ToolPackMountReceiptSchema,
  ToolPackMountRequestSchema,
  VsCodeMountReceiptSchema,
} from "@hitchlet/contracts";
import { legacyRuntimeToolPackId } from "@hitchlet/contracts/internal";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { apiError, parseInput } from "./requests.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import {
  ToolMountUnconfirmed,
  type ToolPackActivations,
} from "@hitchlet/tooling";

type MountRoute = { Params: { ticketId: string; toolId?: string } };

/**
 * Registers the verified package mount and the existing consumer alias.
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
  async function handle(
    legacy: boolean,
    request: FastifyRequest<MountRoute>,
    reply: FastifyReply,
  ) {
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
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !key || key.length > 200)
      throw new RangeError("Invalid Idempotency-Key");
    const body = parseInput(ToolPackMountRequestSchema, request.body);
    const ticketId = parseInput(z.string().uuid(), request.params.ticketId);
    const toolId = legacy
      ? legacyRuntimeToolPackId
      : parseInput(ToolPackIdSchema, request.params.toolId);
    try {
      const receipt = await tools.mount(
        actor.consumerId,
        ticketId,
        toolId,
        key,
        body,
      );
      const response = legacy
        ? VsCodeMountReceiptSchema.parse({
            ticketId,
            ...body,
            operationId: receipt.operationId,
            status: receipt.status,
            executable: "/opt/hitchlet-tools/vscode/bin/code-server",
          })
        : ToolPackMountReceiptSchema.parse(receipt);
      return reply.header("Cache-Control", "no-store").send(response);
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
  }

  app.post<MountRoute>(
    "/v1/tickets/:ticketId/tool-packs/:toolId",
    handle.bind(undefined, false),
  );
  app.post<MountRoute>(
    "/v1/tickets/:ticketId/tools/vscode",
    handle.bind(undefined, true),
  );
}
