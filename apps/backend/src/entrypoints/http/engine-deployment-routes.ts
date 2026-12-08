import {
  EngineDeploymentReceiptSchema,
  EngineDeploymentViewSchema,
} from "@hitchlet/contracts/admin";
import type { EngineDeployment } from "@hitchlet/inventory";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseInput } from "./requests.js";

const machine = z.object({ machineId: z.uuid() });

/** Exposes the engine action at the target OS and reads its durable status. */
export function registerEngineDeploymentRoutes(
  app: FastifyInstance,
  service: EngineDeployment,
  requireAdmin: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<{ consumerId: string }>,
): void {
  app.get(
    "/v1/machines/:machineId/engine-deployment",
    async (request, reply) => {
      await requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      const { machineId } = parseInput(machine, request.params);
      return EngineDeploymentViewSchema.parse(await service.view(machineId));
    },
  );
  app.post(
    "/v1/machines/:machineId/engine-deployment",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const { machineId } = parseInput(machine, request.params);
      const receipt = await service.start(machineId, actor.consumerId, () =>
        app.log.warn(
          { machineId },
          "Host engine deployment could not finalize; use its durable operation status",
        ),
      );
      reply.header("Cache-Control", "no-store");
      return reply.code(202).send(EngineDeploymentReceiptSchema.parse(receipt));
    },
  );
}
