import {
  VmDeviceTransportInputSchema,
  VmDeviceTransportReceiptSchema,
  VmDeviceTransportsSchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DeviceVmRuntime } from "../../bootstrap/providers/runtime/device-vm-runtime.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import { parseInput } from "./requests.js";

const machineParams = z.object({ machineId: z.uuid() });
const connectionParams = z.object({ connectionId: z.uuid() });

/** Reads and switches a registered host's existing VM runtime connections. */
export function registerVmDeviceTransportRoutes(
  app: FastifyInstance,
  runtime: Pick<DeviceVmRuntime, "listTransports" | "switchTransport">,
  requireAdmin: IdentifyRequest,
): void {
  app.get(
    "/v1/machines/:machineId/vm-device-transports",
    async (request, reply) => {
      await requireAdmin(request);
      const { machineId } = parseInput(machineParams, request.params);
      reply.header("Cache-Control", "no-store");
      return VmDeviceTransportsSchema.parse(
        await runtime.listTransports(machineId),
      );
    },
  );
  app.post(
    "/v1/provider-connections/:connectionId/device-transport",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const { connectionId } = parseInput(connectionParams, request.params);
      const input = parseInput(VmDeviceTransportInputSchema, request.body);
      reply.header("Cache-Control", "no-store");
      return VmDeviceTransportReceiptSchema.parse(
        await runtime.switchTransport(connectionId, input, {
          consumerId: actor.consumerId,
          requestId: request.id,
        }),
      );
    },
  );
}
