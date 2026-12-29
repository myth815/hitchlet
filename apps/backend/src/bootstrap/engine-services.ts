import { DockerDesktopAssets } from "./providers/runtime/docker-desktop-assets.js";
import { VmEngineAssets } from "./providers/runtime/vm-engine-assets.js";
import { backgroundFailureLogFields } from "./logging/background-failures.js";
import { EngineDeployment } from "@hitchlet/inventory";
import {
  EngineInstallRequestSchema,
  EngineInstallAcceptedSchema,
  MachineEnginesSchema,
} from "@hitchlet/contracts/admin";
import { projectMachineEngines } from "@hitchlet/inventory";
import { registerEngineRetirementRoutes } from "../entrypoints/http/engine-retirement-routes.js";
import { EngineRetirementService } from "../workflows/manage-platform/engine-retirement.js";
import { registerEngineDeploymentRoutes } from "../entrypoints/http/engine-deployment-routes.js";
import { registerVmEngineSetupRoutes } from "../entrypoints/http/vm-engine-setup-routes.js";
import { VmEngineSetup } from "../workflows/manage-platform/vm-engine-setup.js";
import { registerVmDeviceTransportRoutes } from "../entrypoints/http/vm-device-transport-routes.js";
import { probeDirectDocker } from "@hitchlet/provider-docker";
import {
  DockerEngineInstallConflict,
  UnsupportedEnginePlatform,
  type EngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import type { FastifyInstance } from "fastify";
import path from "node:path";
import type { Config } from "./config.js";
import { randomUUID } from "node:crypto";
import { parseInput, uuidParam } from "../entrypoints/http/requests.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { IdentifyRequest } from "../entrypoints/http/http-authenticator.js";
import type { DeviceActions } from "./controller-services.js";
import type { ControllerOptions } from "./controller-options.js";
/** Composes engine discovery, deployment and retirement on the same device transport. */
export function registerEngineServices(
  app: FastifyInstance,
  config: Config,
  devices: DeviceActions,
  options: Pick<ControllerOptions, "dockerEngineDeployment" | "recoveryState">,
  requireAdmin: IdentifyRequest,
) {
  const { deviceChannels, deviceVmRuntime, deviceDockerChannels, admin } =
    devices;
  const deviceConnections = devices.connections;
  const enrollmentStore = devices.enrollments;
  const discoverEngine = async (
    nativeId: string,
    target: EngineDeploymentTarget,
    managed: boolean,
  ) => {
    if (!("deviceIdentity" in target)) return;
    const evidence = await probeDirectDocker(
      deviceDockerChannels.transport(target.enrollmentId, nativeId),
      nativeId,
      "device",
    );
    await deviceConnections.connectDockerOverDevice(
      target.enrollmentId,
      target.machineId,
      evidence,
      managed,
    );
  };
  const desktopAssetsDirectory =
    config.HITCHLET_DOCKER_ENGINE_ASSETS_DIR ??
    (config.HITCHLET_DEVICE_BIN_DIR
      ? path.join(config.HITCHLET_DEVICE_BIN_DIR, "docker-engine-assets")
      : undefined);
  const desktopAssets = desktopAssetsDirectory
    ? new DockerDesktopAssets(desktopAssetsDirectory)
    : undefined;
  const engineDeployments = new EngineDeployment(
    devices.deployments,
    options.dockerEngineDeployment ?? {
      async supports(target) {
        if (!("deviceIdentity" in target)) return false;
        if (target.os === "linux")
          return /^Ubuntu(?:\s|$)/.test(target.osVersion);
        return Boolean(await desktopAssets?.release(target));
      },
      async ensure(target, operationId) {
        if (!("deviceIdentity" in target))
          throw new UnsupportedEnginePlatform();
        if (target.os === "linux")
          return deviceDockerChannels.install(target.enrollmentId, operationId);
        const artifact = await desktopAssets?.release(target);
        if (!artifact || !desktopAssets)
          throw new DockerEngineInstallConflict(
            "docker_desktop_artifact_unavailable",
          );
        return deviceDockerChannels.installDesktop(
          target.enrollmentId,
          operationId,
          artifact,
          () => desktopAssets.open(target, artifact.digest),
        );
      },
    },
    (input) => admin.registerNode(input),
    randomUUID,
    Date.now,
    discoverEngine,
  );
  registerEngineDeploymentRoutes(app, engineDeployments, requireAdmin);
  registerVmDeviceTransportRoutes(app, deviceVmRuntime, requireAdmin);
  const vmAssetsDirectory =
    config.HITCHLET_VM_ENGINE_ASSETS_DIR ??
    (config.HITCHLET_DEVICE_BIN_DIR
      ? path.join(config.HITCHLET_DEVICE_BIN_DIR, "vm-engine-assets")
      : undefined);
  const vmEngineAssets = vmAssetsDirectory
    ? new VmEngineAssets(vmAssetsDirectory)
    : undefined;
  const vmEngineSetup = new VmEngineSetup(
    devices.vmSetup,
    deviceChannels,
    deviceVmRuntime,
    (input) => admin.registerNode(input),
    Date.now,
    vmEngineAssets,
  );
  const engineDirectory = devices.engineDirectory;
  const engineRetirements = new EngineRetirementService(
    engineDirectory,
    deviceDockerChannels,
    Date.now,
    vmEngineSetup,
  );
  const readMachineEngines = async (machineId: string) => {
    const [inventory, enrollment, nodes, docker, vm] = await Promise.all([
      enrollmentStore.deviceInventory(machineId),
      enrollmentStore.find(machineId, "machine"),
      engineDirectory.engines(machineId),
      engineDeployments.view(machineId),
      vmEngineSetup.read(machineId),
    ]);
    const dockerReachable =
      enrollment !== undefined &&
      !enrollment.retirement &&
      deviceChannels.commandState(enrollment.id, ["docker.open"]) === "ready";
    const snapshot = inventory?.snapshot;
    const vmInstallation = vmEngineSetup.installation(
      vm,
      snapshot,
      nodes,
      inventory?.hypervRoleObservedAtMs ?? null,
    );
    const installers = [
      {
        option: deviceDockerChannels.installOption(docker, snapshot, nodes),
        operationId: docker.operation?.id,
        start: (actor: string) =>
          engineDeployments.start(machineId, actor, (error) =>
            app.log.warn(
              backgroundFailureLogFields("engine-install", error),
              "Could not install engine",
            ),
          ),
      },
      {
        option: vmInstallation.option,
        operationId:
          vm.operation?.provider === vm.provider &&
          vm.operation.phase !== "retired"
            ? vm.operation.id
            : undefined,
        start: async (actor: string) => {
          const receipt = await vmEngineSetup.start(
            machineId,
            actor,
            vm.provider,
          );
          reconcileEngineDeployments();
          return receipt;
        },
      },
    ];
    return {
      installers,
      view: projectMachineEngines({
        machineId,
        snapshot,
        nodes: nodes.map((node) =>
          node.provider === "docker" &&
          enrollment &&
          !deviceDockerChannels.canUninstall(enrollment.id)
            ? { ...node, canUninstall: false }
            : node,
        ),
        docker,
        vm,
        dockerReachable,
        installOptions: installers.flatMap(({ option }) =>
          option ? [option] : [],
        ),
        discoveredVm: vmInstallation.discovered,
      }),
    };
  };
  app.get("/v1/machines/:machineId/engines", async (request, reply) => {
    await requireAdmin(request);
    const machineId = uuidParam(request.params, "machineId");
    return reply
      .header("Cache-Control", "no-store")
      .send(
        MachineEnginesSchema.parse((await readMachineEngines(machineId)).view),
      );
  });
  let engineRecovery: Promise<void> | undefined;
  let engineRecoveryClosing = false;
  const recoverEngine = (kind: string, operation: () => Promise<void>) =>
    operation().catch((error: unknown) => {
      app.log.warn(
        backgroundFailureLogFields(kind, error),
        "Could not continue a saved Engine operation",
      );
    });
  const reconcileEngineDeployments = (): void => {
    if (
      engineRecoveryClosing ||
      (options.recoveryState?.() ?? "ready") !== "ready"
    )
      return;
    engineRecovery ??= Promise.all([
      recoverEngine("engine-deployment-recovery", () =>
        engineDeployments.reconcile(),
      ),
      recoverEngine("engine-retirement-recovery", () =>
        engineRetirements.reconcile(),
      ),
      recoverEngine("vm-engine-setup-recovery", () =>
        vmEngineSetup.reconcile(),
      ),
    ])
      .then(() => undefined)
      .finally(() => {
        engineRecovery = undefined;
      });
  };
  app.post(
    "/v1/machines/:machineId/engines/install",
    async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const machineId = uuidParam(request.params, "machineId");
      const { optionId } = parseInput(EngineInstallRequestSchema, request.body);
      const { installers } = await readMachineEngines(machineId);
      const choice = installers.find(({ option }) => option?.id === optionId);
      const operationId =
        choice?.option?.status === "available"
          ? (await choice.start(actor.consumerId))?.id
          : choice?.operationId;
      if (!operationId) throw new ApplicationError("conflict");
      return reply
        .code(202)
        .header("Cache-Control", "no-store")
        .send(EngineInstallAcceptedSchema.parse({ operationId }));
    },
  );
  registerEngineRetirementRoutes(
    app,
    engineRetirements,
    requireAdmin,
    reconcileEngineDeployments,
  );
  registerVmEngineSetupRoutes(
    app,
    vmEngineSetup,
    requireAdmin,
    reconcileEngineDeployments,
  );
  const engineRecoveryTimer = setInterval(reconcileEngineDeployments, 5_000);
  engineRecoveryTimer.unref();
  app.addHook("onReady", async () => reconcileEngineDeployments());
  app.addHook("onClose", async () => {
    engineRecoveryClosing = true;
    clearInterval(engineRecoveryTimer);
    await engineRecovery;
  });
  return { desktopAssets, vmEngineAssets, engineDeployments, vmEngineSetup };
}
