import {
  EngineRetirementRequestSchema,
  EngineRetirementSchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EngineRetirementService } from "../../workflows/manage-platform/engine-retirement.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import { parseInput } from "./requests.js";

const path = "/v1/nodes/:nodeId/engine-retirement";
const params = z.object({ nodeId: z.uuid() });

/** An administrator manages retirement at the corresponding engine node. */
export function registerEngineRetirementRoutes(
  app: FastifyInstance,
  service: EngineRetirementService,
  requireAdmin: IdentifyRequest,
  wake: () => void,
) {
  app.get(path, async (request, reply) => {
    await requireAdmin(request);
    const { nodeId } = parseInput(params, request.params);
    reply.header("Cache-Control", "no-store");
    return EngineRetirementSchema.nullable().parse(await service.read(nodeId));
  });
  app.post(path, async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const { nodeId } = parseInput(params, request.params);
    const { action } = parseInput(
      EngineRetirementRequestSchema,
      request.body ?? {},
    );
    const receipt = await service.start(nodeId, actor.consumerId, action);
    wake();
    return reply
      .code(202)
      .header("Cache-Control", "no-store")
      .send(EngineRetirementSchema.parse(receipt));
  });
}
