import {
  LeaseMemoryExpansionReceiptSchema,
  LeaseMemoryExpansionRequestSchema,
} from "@hitchlet/contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { LeaseMemory } from "../../workflows/manage-environment/lease-memory.js";
import { AuthFailure, type IdentifyRequest } from "./http-authenticator.js";
import { apiError, parseInput } from "./requests.js";

export function registerLeaseMemoryRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  memory: Pick<LeaseMemory, "expand">,
  recoveryState: (() => "ready" | "recovering" | "unavailable") | undefined,
) {
  app.put<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/memory",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        throw new AuthFailure("forbidden");
      if ((recoveryState?.() ?? "ready") !== "ready")
        return reply
          .code(503)
          .send(apiError(request.id, "recovery_in_progress", true));
      const ticketId = parseInput(z.uuid(), request.params.ticketId);
      const input = parseInput(LeaseMemoryExpansionRequestSchema, request.body);
      const receipt = await memory.expand(actor.consumerId, ticketId, input);
      return reply
        .header("Cache-Control", "no-store")
        .send(LeaseMemoryExpansionReceiptSchema.parse(receipt));
    },
  );
}
