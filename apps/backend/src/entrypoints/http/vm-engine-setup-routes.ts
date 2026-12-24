import {
  VmEngineSetupViewSchema,
  VmEngineSetupReceiptSchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { VmEngineSetup } from "../../workflows/manage-platform/vm-engine-setup.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import { parseInput } from "./requests.js";

const path = "/v1/machines/:machineId/vm-engine-setup";
const params = z.object({ machineId: z.uuid() });

export function registerVmEngineSetupRoutes(
  app: FastifyInstance,
  setup: VmEngineSetup,
  requireAdmin: IdentifyRequest,
  wake: () => void,
) {
  app.get(path, async (request, reply) => {
    await requireAdmin(request);
    const { machineId } = parseInput(params, request.params);
    reply.header("Cache-Control", "no-store");
    return VmEngineSetupViewSchema.parse(await setup.read(machineId));
  });
  app.post(path, async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const { machineId } = parseInput(params, request.params);
    const result = await setup.start(machineId, actor.consumerId);
    wake();
    return reply
      .code(202)
      .header("Cache-Control", "no-store")
      .send(VmEngineSetupReceiptSchema.parse(result));
  });
}
