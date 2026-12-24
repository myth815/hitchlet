import {
  AccessCommandRequestSchema,
  ConsoleCredentialRequestSchema,
  ConsoleCommandSchema,
} from "@hitchlet/contracts";
import type {
  ConsoleCredentialService,
  ConsoleService,
} from "@hitchlet/access";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiError, parseInput } from "./requests.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { AccessService } from "../../bootstrap/access/ssh-access.js";

/** Issue the original lease's access and console grants through the installed capabilities. */
export function registerTicketAccessRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  capabilities: {
    readonly access: AccessService | undefined;
    readonly consoleService: ConsoleService | undefined;
    readonly consoleCredentials: ConsoleCredentialService | undefined;
  },
) {
  const { access, consoleService, consoleCredentials } = capabilities;
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/access",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (!access)
        return reply
          .code(503)
          .send(apiError(request.id, "access_unavailable", true));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const requestBody = parseInput(AccessCommandRequestSchema, request.body);
      const grant = await access.get(
        actor.consumerId,
        request.params.ticketId,
        key,
        requestBody.generation,
      );
      return reply
        .code(200)
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .send(grant);
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/console",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (!consoleService)
        return reply
          .code(503)
          .send(apiError(request.id, "access_unavailable", true));
      const result = await consoleService.command(
        actor.consumerId,
        request.params.ticketId,
        parseInput(ConsoleCommandSchema, request.body),
      );
      return reply
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .send(result);
    },
  );
  app.post<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/console-credentials",
    async (request, reply) => {
      const actor = await identify(request, true);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (!consoleCredentials)
        return reply
          .code(503)
          .send(apiError(request.id, "access_unavailable", true));
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Invalid Idempotency-Key");
      const body = parseInput(ConsoleCredentialRequestSchema, request.body);
      const result = await consoleCredentials.prepare(
        actor.consumerId,
        request.params.ticketId,
        body.generation,
        key,
      );
      return reply
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .send(result);
    },
  );
  app.get<{ Params: { ticketId: string } }>(
    "/v1/tickets/:ticketId/console-credentials",
    async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      if (!consoleCredentials)
        return reply
          .code(503)
          .send(apiError(request.id, "access_unavailable", true));
      const query = parseInput(
        z.object({ generation: z.coerce.number().int().positive() }).strict(),
        request.query,
      );
      const result = await consoleCredentials.read(
        actor.consumerId,
        request.params.ticketId,
        query.generation,
      );
      return reply
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .send(result);
    },
  );
}
