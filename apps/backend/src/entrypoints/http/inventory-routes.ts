import type { FastifyInstance } from "fastify";
import { apiError, ifMatchVersion, parseInput, uuidParam } from "./requests.js";
import { AuthFailure } from "./http-authenticator.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import {
  ProviderConnectionInputSchema,
  MachineInputSchema,
  MachineDisplayNameUpdateSchema,
  MachineDisplayNameReceiptSchema,
  MachineUsageModeUpdateSchema,
  MachineUsageModeReceiptSchema,
  NodeInputSchema,
  EngineStorageRevisionSchema,
  EngineStorageUpdateSchema,
  NodeRuntimeConfigSchema,
  TartNodeRuntimeConfigSchema,
  HyperVNodeRuntimeConfigSchema,
  NodeCapabilityAttestationSchema,
  NodeCapabilityAttestationReceiptSchema,
  ProviderConnectionViewSchema,
  NodeViewSchema,
  AdminInstallationViewSchema,
  ControllerAddressInputSchema,
  ControllerAddressSettingsSchema,
  ProviderOperationReceiptSchema,
  MachineReceiptSchema,
  NodeReceiptSchema,
  MachineDependencyViewSchema,
  MachineBudgetUpdateSchema,
  MachineBudgetReceiptSchema,
  MachineDeviceBindingSchema,
  MaintenanceHoldInputSchema,
  MaintenanceHoldReleaseSchema,
  MaintenanceHoldReceiptSchema,
} from "@hitchlet/contracts/admin";
import type { IdentifyRequest } from "./http-authenticator.js";
import type { AdminService } from "../../workflows/manage-platform/inventory-admin.js";
import type { MaintenanceHoldService } from "@hitchlet/maintenance";
/** Device enrollment and address operations used by the inventory HTTP routes. */
export interface DeviceBindingActions {
  bindExistingDevice(
    machineId: string,
    enrollmentId: string,
    actor: string,
    requestId: string,
    now: number,
  ): Promise<void>;
}

export interface ControllerAddressActions {
  controllerOrigin(): Promise<string | null | undefined>;
  setControllerOrigin(
    origin: string | null,
  ): Promise<string | null | undefined>;
}

/** Registers machine and node changes, manual enrollment bindings and maintenance holds. */
export function registerInventoryRoutes(
  app: FastifyInstance,
  identify: IdentifyRequest,
  requireAdmin: IdentifyRequest,
  admin: AdminService,
  maintenanceHolds: MaintenanceHoldService,
  enrollmentStore: DeviceBindingActions,
  addressStore: ControllerAddressActions,
  enrollmentOrigin: string | undefined,
) {
  app.get("/v1/admin/installation", async (request, reply) => {
    await requireAdmin(request);
    const installation = await admin.getInstallation();
    if (!installation) throw new ApplicationError("not_found");
    reply.header("Cache-Control", "no-store");
    return AdminInstallationViewSchema.parse(installation);
  });
  app.get("/v1/admin/controller-address", async (request, reply) => {
    await requireAdmin(request);
    const origin = await addressStore.controllerOrigin();
    if (origin === undefined) throw new ApplicationError("not_found");
    reply.header("Cache-Control", "no-store");
    return ControllerAddressSettingsSchema.parse({
      origin,
      deploymentOrigin: enrollmentOrigin ?? null,
    });
  });
  app.put("/v1/admin/controller-address", async (request, reply) => {
    await requireAdmin(request, true);
    const input = parseInput(ControllerAddressInputSchema, request.body);
    const origin = await addressStore.setControllerOrigin(
      input.origin === null ? null : new URL(input.origin).origin,
    );
    if (origin === undefined) throw new ApplicationError("not_found");
    reply.header("Cache-Control", "no-store");
    return ControllerAddressSettingsSchema.parse({
      origin,
      deploymentOrigin: enrollmentOrigin ?? null,
    });
  });
  app.get("/v1/machines", async (request, reply) => {
    await requireAdmin(request);
    reply.header("Cache-Control", "no-store");
    return MachineDependencyViewSchema.array().parse(
      await admin.machineDependencies(),
    );
  });
  app.get(
    "/v1/machines/:machineId/maintenance-holds",
    async (request, reply) => {
      const actor = await identify(request);
      reply.header("Cache-Control", "no-store");
      return MaintenanceHoldReceiptSchema.array().parse(
        await maintenanceHolds.list(uuidParam(request.params, "machineId"), {
          consumerId: actor.consumerId,
          scopes: actor.scopes,
        }),
      );
    },
  );
  app.get(
    "/v1/machines/:machineId/maintenance-holds/:holdId",
    async (request, reply) => {
      const actor = await identify(request);
      reply.header("Cache-Control", "no-store");
      return MaintenanceHoldReceiptSchema.parse(
        await maintenanceHolds.get(
          uuidParam(request.params, "machineId"),
          uuidParam(request.params, "holdId"),
          { consumerId: actor.consumerId, scopes: actor.scopes },
        ),
      );
    },
  );
  app.put(
    "/v1/machines/:machineId/maintenance-holds/:holdId",
    async (request, reply) => {
      const actor = await identify(request, true),
        machineId = uuidParam(request.params, "machineId"),
        holdId = uuidParam(request.params, "holdId"),
        holdActor = { consumerId: actor.consumerId, scopes: actor.scopes };
      if (actor.role === "viewer") throw new AuthFailure("forbidden");
      const receipt = await maintenanceHolds.acquire({
        machineId,
        holdId,
        body: parseInput(MaintenanceHoldInputSchema, request.body),
        actor: holdActor,
        requestId: request.id,
      });
      reply.header("Cache-Control", "no-store");
      return MaintenanceHoldReceiptSchema.parse(receipt);
    },
  );
  app.post(
    "/v1/machines/:machineId/maintenance-holds/:holdId/release",
    async (request, reply) => {
      const actor = await identify(request, true),
        machineId = uuidParam(request.params, "machineId"),
        holdId = uuidParam(request.params, "holdId");
      if (actor.role === "viewer") throw new AuthFailure("forbidden");
      parseInput(MaintenanceHoldReleaseSchema, request.body);
      const receipt = await maintenanceHolds.release({
        machineId,
        holdId,
        actor: { consumerId: actor.consumerId, scopes: actor.scopes },
        requestId: request.id,
      });
      reply.header("Cache-Control", "no-store");
      return MaintenanceHoldReceiptSchema.parse(receipt);
    },
  );
  app.put("/v1/machines/:machineId/budget", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(MachineBudgetUpdateSchema, request.body);
    const result = await admin.updateBudget({
      ...body,
      machineId: uuidParam(request.params, "machineId"),
      operatorId: actor.consumerId,
      requestId: request.id,
    });
    return reply
      .header("ETag", `"${result.version}"`)
      .send(MachineBudgetReceiptSchema.parse(result));
  });
  app.put("/v1/machines/:machineId/device-binding", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const { enrollmentId } = parseInput(
      MachineDeviceBindingSchema,
      request.body,
    );
    await enrollmentStore.bindExistingDevice(
      uuidParam(request.params, "machineId"),
      enrollmentId,
      actor.consumerId,
      request.id,
      Date.now(),
    );
    return reply.code(204).send();
  });
  app.post("/v1/provider-connections", async (request, reply) => {
    await requireAdmin(request, true);
    const body = parseInput(ProviderConnectionInputSchema, request.body);
    const result =
      "backendKind" in body
        ? await admin.discoverHyperV(body)
        : await admin.discoverTart(body);
    reply.header("Cache-Control", "no-store");
    return reply.code(202).send(ProviderOperationReceiptSchema.parse(result));
  });
  app.post<{ Params: { operationId: string } }>(
    "/v1/provider-discovery/:operationId/retry",
    async (request, reply) => {
      await requireAdmin(request, true);
      const result = await admin.retryDiscovery(request.params.operationId);
      if (!result)
        return reply.code(404).send(apiError(request.id, "not_found", false));
      reply.header("Cache-Control", "no-store");
      return reply.code(200).send(ProviderOperationReceiptSchema.parse(result));
    },
  );
  app.get<{ Params: { operationId: string } }>(
    "/v1/provider-discovery/:operationId",
    async (request, reply) => {
      await requireAdmin(request);
      const receipt = await admin.discoveryReceipt(request.params.operationId);
      if (!receipt)
        return reply.code(404).send(apiError(request.id, "not_found", false));
      reply.header("Cache-Control", "no-store");
      return ProviderOperationReceiptSchema.parse(receipt);
    },
  );
  app.post("/v1/machines", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(MachineInputSchema, request.body);
    return reply.code(201).send(
      MachineReceiptSchema.parse(
        await admin.createMachine({
          ...body,
          operatorId: actor.consumerId,
        }),
      ),
    );
  });
  app.put("/v1/machines/:machineId/display-name", async (request) => {
    await requireAdmin(request, true);
    const id = uuidParam(request.params, "machineId");
    const { name } = parseInput(MachineDisplayNameUpdateSchema, request.body);
    const machine = await admin.renameMachine(id, name);
    if (!machine) throw new ApplicationError("not_found");
    return MachineDisplayNameReceiptSchema.parse(machine);
  });
  app.put("/v1/machines/:machineId/usage-mode", async (request, reply) => {
    await requireAdmin(request, true);
    const id = uuidParam(request.params, "machineId");
    const { usageMode } = parseInput(
      MachineUsageModeUpdateSchema,
      request.body,
    );
    const machine = await admin.setMachineUsageMode(id, usageMode);
    if (!machine) throw new ApplicationError("not_found");
    return reply
      .header("Cache-Control", "no-store")
      .send(MachineUsageModeReceiptSchema.parse(machine));
  });
  app.post("/v1/nodes", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(NodeInputSchema, request.body);
    return reply
      .code(201)
      .send(
        NodeReceiptSchema.parse(
          await admin.registerNode({ ...body, operatorId: actor.consumerId }),
        ),
      );
  });
  app.get("/v1/provider-connections", async (request) => {
    await requireAdmin(request);
    return ProviderConnectionViewSchema.array().parse(
      await admin.listConnections(),
    );
  });
  app.put("/v1/nodes/:nodeId/engine-storage", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const storage = await admin.configureEngineStorage(
      uuidParam(request.params, "nodeId"),
      parseInput(EngineStorageUpdateSchema, request.body),
      actor.consumerId,
      request.id,
    );
    return reply
      .header("Cache-Control", "no-store")
      .send(EngineStorageRevisionSchema.parse(storage));
  });
  app.put("/v1/nodes/:nodeId/runtime-config", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(NodeRuntimeConfigSchema, request.body);
    const result = await admin.configureNodeRuntime({
      nodeId: uuidParam(request.params, "nodeId"),
      expectedVersion: ifMatchVersion(request.headers["if-match"]),
      config: body,
      operatorId: actor.consumerId,
      requestId: request.id,
    });
    return reply.code(200).header("ETag", `"${result.version}"`).send(result);
  });
  app.put("/v1/nodes/:nodeId/tart-runtime-config", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(TartNodeRuntimeConfigSchema, request.body);
    const result = await admin.configureTartNodeRuntime({
      nodeId: uuidParam(request.params, "nodeId"),
      expectedVersion: ifMatchVersion(request.headers["if-match"]),
      config: body,
      operatorId: actor.consumerId,
      requestId: request.id,
    });
    return reply.code(200).header("ETag", `"${result.version}"`).send(result);
  });
  app.put("/v1/nodes/:nodeId/hyperv-runtime-config", async (request, reply) => {
    const actor = await requireAdmin(request, true);
    const body = parseInput(HyperVNodeRuntimeConfigSchema, request.body);
    const result = await admin.configureHyperVNodeRuntime({
      nodeId: uuidParam(request.params, "nodeId"),
      expectedVersion: ifMatchVersion(request.headers["if-match"]),
      config: body,
      operatorId: actor.consumerId,
      requestId: request.id,
    });
    return reply.header("ETag", `"${result.version}"`).send(result);
  });
  app.post(
    "/v1/nodes/:nodeId/capability-attestations",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const body = parseInput(NodeCapabilityAttestationSchema, request.body);
      const result = NodeCapabilityAttestationReceiptSchema.parse(
        "backendKind" in body
          ? body.backendKind === "hyperv"
            ? await admin.attestHyperVNodeCapabilities({
                nodeId: uuidParam(request.params, "nodeId"),
                expectedVersion: ifMatchVersion(request.headers["if-match"]),
                ...body,
                operatorId: actor.consumerId,
                requestId: request.id,
              })
            : await admin.attestTartNodeCapabilities({
                nodeId: uuidParam(request.params, "nodeId"),
                expectedVersion: ifMatchVersion(request.headers["if-match"]),
                ...body,
                operatorId: actor.consumerId,
                requestId: request.id,
              })
          : await admin.attestNodeCapabilities({
              nodeId: uuidParam(request.params, "nodeId"),
              expectedVersion: ifMatchVersion(request.headers["if-match"]),
              ...body,
              engineId: body.expectedEngineId,
              dockerVersion: body.expectedDockerVersion,
              operatorId: actor.consumerId,
              requestId: request.id,
            }),
      );
      return reply.code(200).header("ETag", `"${result.version}"`).send(result);
    },
  );
  app.get("/v1/nodes", async (request) => {
    await requireAdmin(request);
    return NodeViewSchema.array().parse(await admin.listNodes());
  });
}
