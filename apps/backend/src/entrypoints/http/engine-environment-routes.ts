import {
  EngineEnvironmentReceiptSchema,
  EngineEnvironmentReceiptsSchema,
  EngineEnvironmentRequestSchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { parseInput } from "./requests.js";
import type { EngineEnvironments } from "../../workflows/manage-infrastructure/engine-environments.js";

const machine = z.object({ machineId: z.uuid() });
const operation = machine.extend({ operationId: z.uuid() });
const collection = "/v1/machines/:machineId/engine-environments";
const item = collection + "/:operationId";

/** Host-scoped commands reuse the same authenticated administrator and original request. */
export function registerEngineEnvironmentRoutes(
  app: FastifyInstance,
  service: EngineEnvironments,
  requireAdmin: (
    request: FastifyRequest,
    write?: boolean,
  ) => Promise<{ consumerId: string }>,
  wake: () => void,
): void {
  app.get(collection, async (request, reply) => {
    const actor = await requireAdmin(request);
    const { machineId } = parseInput(machine, request.params);
    reply.header("Cache-Control", "no-store");
    return EngineEnvironmentReceiptsSchema.parse(
      await service.list(actor.consumerId, machineId),
    );
  });
  app.put(item, async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const { machineId, operationId } = parseInput(operation, request.params);
    const body = parseInput(EngineEnvironmentRequestSchema, request.body);
    const receipt = await service.submit(
      actor.consumerId,
      machineId,
      operationId,
      body,
    );
    wake();
    return reply
      .code(202)
      .header("Cache-Control", "no-store")
      .send(EngineEnvironmentReceiptSchema.parse(receipt));
  });
  app.post(item + "/retry", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const { machineId, operationId } = parseInput(operation, request.params);
    const receipt = await service.retry(
      actor.consumerId,
      machineId,
      operationId,
    );
    wake();
    return reply
      .code(202)
      .header("Cache-Control", "no-store")
      .send(EngineEnvironmentReceiptSchema.parse(receipt));
  });
}
