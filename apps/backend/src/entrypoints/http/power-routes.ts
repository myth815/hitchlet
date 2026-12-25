import type { EnvironmentPower } from "@hitchlet/environments";
import {
  DevicePowerViewSchema,
  DevicePowerRequestSchema,
  InstancePowerRequestSchema,
  DevicePowerReceiptSchema,
  PowerSettingsViewSchema,
  PowerSettingsUpdateSchema,
  PowerSamplesSchema,
  PlugInputSchema,
  PlugEditSchema,
  PlugBindingSchema,
  PlugAbandonSchema,
  PlugRemovalSchema,
  PlugListSchema,
  PlugDiscoverySchema,
  PlugScanSchema,
  PlugScanSettingsSchema,
  PlugScanSiteSchema,
  PlugScanSettingsViewSchema,
  PlugListQuerySchema,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { DevicePower } from "../../bootstrap/device-power.js";
import type { IdentifyRequest } from "./http-authenticator.js";
import { parseInput } from "./requests.js";

export function registerPowerRoutes(
  app: FastifyInstance,
  power: DevicePower,
  allocations: EnvironmentPower,
  requireAdmin: IdentifyRequest,
) {
  const machineParams = z.object({ id: z.uuid() });
  const root = "/v1/private-cloud/smart-plugs";
  const plugs = power.plugs;
  app.get(root, async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    return plugs.list(parseInput(PlugListQuerySchema, request.query).machineId);
  });
  app.post(root, async (request) => {
    await requireAdmin(request, true);
    return plugs.register(parseInput(PlugInputSchema, request.body));
  });
  app.get(root + "/scan-settings", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    const { siteId } = parseInput(PlugScanSiteSchema, request.query);
    return PlugScanSettingsViewSchema.parse(await plugs.scanSettings(siteId));
  });
  app.put(root + "/scan-settings", async (request, reply) => {
    await requireAdmin(request, true);
    reply.header("Cache-Control", "no-store");
    return PlugScanSettingsViewSchema.parse(
      await plugs.configureScan(
        parseInput(PlugScanSettingsSchema, request.body),
      ),
    );
  });
  app.post(root + "/discover", async (request) => {
    await requireAdmin(request, true);
    const { siteId, address } = parseInput(PlugScanSchema, request.body);
    return PlugDiscoverySchema.parse(await plugs.discover(siteId, address));
  });
  app.put(root + "/:id", async (request) => {
    await requireAdmin(request, true);
    return plugs.edit(
      parseInput(machineParams, request.params).id,
      parseInput(PlugEditSchema, request.body),
    );
  });
  app.post(root + "/:id/refresh", async (request) => {
    await requireAdmin(request, true);
    return plugs.refresh(parseInput(machineParams, request.params).id);
  });
  app.post(root + "/:id/remove", async (request) => {
    await requireAdmin(request, true);
    return plugs.remove(
      parseInput(machineParams, request.params).id,
      parseInput(PlugRemovalSchema, request.body).expectedBindingId,
    );
  });
  app.post(root + "/:id/abandon", async (request) => {
    const actor = await requireAdmin(request, true);
    const { bindingId, operationId } = parseInput(
      PlugAbandonSchema,
      request.body,
    );
    return power.abandon(
      parseInput(machineParams, request.params).id,
      bindingId,
      operationId,
      actor.consumerId,
    );
  });
  app.put("/v1/machines/:id/smart-plug", async (request) => {
    await requireAdmin(request, true);
    return PlugListSchema.parse(
      await plugs.bind(
        parseInput(machineParams, request.params).id,
        parseInput(PlugBindingSchema, request.body),
      ),
    );
  });
  for (const [path, environment, requestSchema] of [
    ["/v1/machines/:id/device-power", power, DevicePowerRequestSchema],
    [
      "/v1/environments/:id/device-power",
      allocations,
      InstancePowerRequestSchema,
    ],
  ] as const) {
    app.get(path, async (request, reply) => {
      await requireAdmin(request);
      const { id } = parseInput(machineParams, request.params);
      reply.header("Cache-Control", "no-store");
      return DevicePowerViewSchema.parse(await environment.view(id));
    });
    app.post(path, async (request, reply) => {
      await requireAdmin(request, true);
      const { id } = parseInput(machineParams, request.params);
      const input = parseInput(requestSchema, request.body);
      reply.header("Cache-Control", "no-store");
      return DevicePowerReceiptSchema.parse(
        environment === power
          ? await power.request(
              id,
              input.action,
              "expectedBindingId" in input
                ? input.expectedBindingId
                : undefined,
              "vmEngineOperationId" in input
                ? input.vmEngineOperationId
                : undefined,
            )
          : await environment.request(id, input.action),
      );
    });
  }
  app.get("/v1/machines/:id/power-settings", async (request, reply) => {
    await requireAdmin(request);
    const { id } = parseInput(machineParams, request.params);
    reply.header("Cache-Control", "no-store");
    return PowerSettingsViewSchema.parse(await power.settings(id));
  });
  app.put("/v1/machines/:id/power-settings", async (request, reply) => {
    await requireAdmin(request, true);
    const { id } = parseInput(machineParams, request.params);
    reply.header("Cache-Control", "no-store");
    return PowerSettingsViewSchema.parse(
      await power.configure(
        id,
        parseInput(PowerSettingsUpdateSchema, request.body),
      ),
    );
  });
  app.get("/v1/machines/:id/power-samples", async (request, reply) => {
    await requireAdmin(request);
    const { id } = parseInput(machineParams, request.params);
    const { minutes } = parseInput(
      z.object({ minutes: z.coerce.number().int().min(1).max(10080) }),
      request.query,
    );
    reply.header("Cache-Control", "no-store");
    return PowerSamplesSchema.parse(
      await power.samples(id, Date.now() - minutes * 60000),
    );
  });
}
