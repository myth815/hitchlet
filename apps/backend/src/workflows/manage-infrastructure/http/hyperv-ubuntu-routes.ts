import {
  HyperVUbuntuDockerRequestSchema,
  HyperVUbuntuRequestSchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import { parseInput, uuidParam } from "../../../entrypoints/http/requests.js";
import type { IdentifyRequest } from "../../../entrypoints/http/http-authenticator.js";
import type { HyperVUbuntuService } from "../hyperv-ubuntu.js";

/**
 * Registers the operator API for managed Ubuntu bases and Docker child nodes.
 * @param app - HTTP server carrying the normal management hooks.
 * @param hypervUbuntu - Base lifecycle used by the runtime.
 * @param requireAdmin - Existing administrator authorization.
 */
export function registerHyperVUbuntuRoutes(
  app: FastifyInstance,
  hypervUbuntu: HyperVUbuntuService,
  requireAdmin: IdentifyRequest,
): void {
  app.put(
    "/v1/infrastructure/hyperv-ubuntu/:allocationId",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const body = parseInput(HyperVUbuntuRequestSchema, request.body);
      const id = uuidParam(request.params, "allocationId");
      return reply
        .code(202)
        .header("Cache-Control", "no-store")
        .send(await hypervUbuntu.create(id, body, actor.consumerId));
    },
  );
  app.get(
    "/v1/infrastructure/hyperv-ubuntu/:allocationId",
    async (request, reply) => {
      await requireAdmin(request);
      return reply
        .header("Cache-Control", "no-store")
        .send(
          await hypervUbuntu.get(uuidParam(request.params, "allocationId")),
        );
    },
  );
  app.put(
    "/v1/infrastructure/hyperv-ubuntu/:allocationId/docker-runtime",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const body = parseInput(HyperVUbuntuDockerRequestSchema, request.body);
      return reply
        .header("Cache-Control", "no-store")
        .send(
          await hypervUbuntu.attachDocker(
            uuidParam(request.params, "allocationId"),
            body,
            actor.consumerId,
          ),
        );
    },
  );
  app.post(
    "/v1/infrastructure/hyperv-ubuntu/:allocationId/release",
    async (request, reply) => {
      await requireAdmin(request, true);
      return reply
        .code(202)
        .header("Cache-Control", "no-store")
        .send(
          await hypervUbuntu.release(uuidParam(request.params, "allocationId")),
        );
    },
  );
}
