import { registerStorageRoutes } from "../entrypoints/http/storage-routes.js";
import { createLeaseRemoteServices } from "./remote/lease-remote.js";
import { LeaseTargets } from "@hitchlet/lease-remote";
import {
  AllocationPower,
  dockerAllocationRuntime,
} from "./allocation-power.js";
import { DeviceDesktop, DeviceTargets } from "@hitchlet/device-remote";
import { NativeDesktopTransport } from "./remote/device-desktop.js";
import { RemoteTargets } from "../workflows/manage-remote/targets.js";
import { registerRemoteRoutes } from "./remote/routes.js";
import { ArtifactSources, NativeOciRegistry } from "@hitchlet/images";
import { defaultArtifactSourceId } from "@hitchlet/contracts";
import { registerArtifactSourceRoutes } from "../entrypoints/http/artifact-source-routes.js";
import { backgroundFailureLogFields } from "./logging/background-failures.js";
import { PublicCloudAccounts } from "@hitchlet/inventory";
import { EngineEnvironments } from "../workflows/manage-infrastructure/engine-environments.js";
import { registerEngineEnvironmentRoutes } from "../entrypoints/http/engine-environment-routes.js";
import { runtimeAgentTransport } from "./providers/runtime/runtime-credentials.js";
import { registerPublicCloudRoutes } from "../entrypoints/http/public-cloud-routes.js";
import { join } from "node:path";
import { DeviceConnections } from "@hitchlet/device-session";
import { FileDeviceTargets } from "../entrypoints/device-channel/target-file.js";
import { followDeviceTarget } from "../entrypoints/device-channel/dial-target.js";
import { sshDeployment } from "../entrypoints/device-channel/ssh-deployment.js";
import { LocalSecretStore } from "./local-secret-store.js";
import { DeviceAuthority } from "../entrypoints/device-channel/authority.js";
import { registerManagementListener } from "../entrypoints/device-channel/management-listener.js";
import { registerDeviceChannelRoutes } from "../entrypoints/http/device-channel-routes.js";
import { enrollOverSsh } from "../workflows/manage-platform/ssh-enrollment.js";
import { registerHostEnrollmentRoutes } from "../entrypoints/http/host-enrollment-routes.js";
import { HostRetirementService } from "../workflows/manage-platform/host-retirement.js";
import { HyperVUbuntuService } from "../workflows/manage-infrastructure/hyperv-ubuntu.js";
import { registerHyperVUbuntuRoutes } from "../entrypoints/http/hyperv-ubuntu-routes.js";
import { registerToolPackRoutes } from "../entrypoints/http/tool-pack-routes.js";
import { registerLeaseMemoryRoutes } from "../entrypoints/http/lease-memory-routes.js";
import { LeaseMemory } from "../workflows/manage-environment/lease-memory.js";
import { DockerLeaseMemoryRuntime } from "@hitchlet/provider-docker";
import { registerSystemProfileRoutes } from "../entrypoints/http/system-profile-routes.js";
import { SystemProfileMonitor } from "../workflows/manage-environment/system-profile-monitor.js";
import { registerLeaseMonitoringRoutes } from "../entrypoints/http/lease-monitoring-routes.js";
import { LeaseMonitoringService } from "../workflows/manage-environment/lease-monitoring.js";
import { DockerLeaseProfile } from "./providers/runtime/docker-profile.js";
import { MiioNetwork } from "./miio-network.js";
import { SmartPlugs } from "./smart-plugs.js";
import { DevicePower } from "./device-power.js";
import { MaintenanceHoldService } from "@hitchlet/maintenance";
import { roleScopes } from "@hitchlet/access";
import { registerPowerRoutes } from "../entrypoints/http/power-routes.js";
import type { FastifyInstance } from "fastify";
import type { Config } from "./config.js";
import { registerTicketAccessRoutes } from "../entrypoints/http/ticket-access-routes.js";
import {
  isExistingTicketRoute,
  registerTicketRoutes,
} from "../entrypoints/http/tickets/ticket-routes.js";
import {
  TicketCleanupProofReader,
  TicketReadyInventoryReader,
} from "@hitchlet/tickets/fulfillment";
import { resourceManifest } from "@hitchlet/environments";
import { registerEnvironmentRoutes } from "../entrypoints/http/environment-routes.js";
import { AuthFailure } from "../entrypoints/http/http-authenticator.js";
import { registerManagementRoutes } from "../entrypoints/management-http/management-routes.js";
import type { ControllerServices } from "./controller-services.js";
import { configuredExecutionModes } from "./providers/execution-registry.js";
import { registerEventRoutes } from "../entrypoints/http/event-routes.js";
import { registerSessionRoutes } from "../entrypoints/http/session-routes.js";
import { registerSystemRoutes } from "../entrypoints/http/system-routes.js";
import { registerManagementJournal } from "../entrypoints/http/management-journal.js";
import { registerInventoryRoutes } from "../entrypoints/http/inventory-routes.js";
import { registerProfileRoutes } from "../entrypoints/http/profile-routes.js";
import { registerImageCommands } from "../entrypoints/http/image-commands.js";
import { registerImageQueries } from "../entrypoints/http/image-queries.js";
import { registerEngineServices } from "./engine-services.js";
/**
 * Installs the application routes for a single Controller. HTTP receives
 * only actions, observations and session effects selected by the composition.
 */
export function registerControllerRoutes(
  app: FastifyInstance,
  config: Config,
  runtime: ControllerServices,
): void {
  const { auth, managementJournal, managementAuthorization } =
    runtime.management;
  const {
    enrollmentSsh,
    deviceChannels,
    deviceVmRuntime,
    directDocker,
    admin,
  } = runtime.devices;
  const {
    leaseAccess,
    consoleService,
    access,
    tools,
    environmentQueries,
    imageQueries,
    eventReader,
    ticketOperations,
  } = runtime.tenant;
  const maintenanceHolds = new MaintenanceHoldService(runtime.management.holds);
  // Disabling admission preserves the owner's existing Ticket lifecycle. All
  // these routes bind queries/commands to actor.consumerId; management and
  // catalog routes still require an active Consumer. POST /tickets retains
  // idempotent recovery, while prepareAcquire rejects every new disabled request.
  const existingApplicationRoutes = new Set([
    "GET /v1/auth/me",
    "DELETE /v1/auth/session",
    "GET /v1/environments",
    "GET /v1/environments/:environmentId",
    "POST /v1/tickets/:ticketId/access",
    "GET /v1/events",
    "GET /v1/events/stream",
  ]);
  const identify = async (
    request: Parameters<typeof auth.authenticate>[0],
    write = false,
  ) =>
    auth.authenticate(
      request,
      write,
      existingApplicationRoutes.has(
        `${request.method} ${request.routeOptions.url}`,
      ) ||
        isExistingTicketRoute(request.method, request.routeOptions.url) ||
        (request.routeOptions.url?.startsWith("/v1/storage/") &&
          (request.method === "GET" || request.method === "DELETE")),
    );
  const fullAdminScopes = roleScopes("admin");
  const hasFullAdminAccess = (
    actor: Awaited<ReturnType<typeof auth.authenticate>>,
  ): boolean =>
    actor.consumerStatus === "active" &&
    actor.role === "admin" &&
    actor.scopes.length === fullAdminScopes.length &&
    fullAdminScopes.every((scope) => actor.scopes.includes(scope));
  const requireAdmin = async (
    request: Parameters<typeof auth.authenticate>[0],
    write = false,
  ) => {
    const actor = await identify(request, write);
    if (!hasFullAdminAccess(actor)) throw new AuthFailure("forbidden");
    return actor;
  };
  const artifactSources = new ArtifactSources(
    runtime.devices.artifactSources,
    new NativeOciRegistry(),
    runtime.secrets,
    config.HITCHLET_OCI_CACHE_ORIGIN ?? null,
  );
  const defaultOrigin = config.HITCHLET_OCI_REGISTRY_ORIGIN;
  if (defaultOrigin || runtime.devices.directDocker) {
    app.addHook("onReady", async () => {
      const configuredSource = await artifactSources.settings(
        defaultArtifactSourceId,
      );
      if (defaultOrigin && !configuredSource) {
        await artifactSources.save(defaultArtifactSourceId, {
          origin: defaultOrigin,
          version: 0,
        });
      }
    });
  }
  registerArtifactSourceRoutes(app, artifactSources, requireAdmin);
  const systemProfileStore = runtime.devices.profiles;
  const profileSecrets = runtime.secrets;
  if (profileSecrets) {
    const systemProfiles = new SystemProfileMonitor(
      systemProfileStore,
      artifactSources,
      (profile, request) =>
        runtimeAgentTransport(profile, profileSecrets, 30_000).exchangeJson(
          "/v1/system-profile",
          request,
        ),
      (error) =>
        app.log.warn(
          { errorName: error instanceof Error ? error.name : "Error" },
          "System profile observation failed",
        ),
    );
    registerSystemProfileRoutes(app, systemProfiles, requireAdmin);
  }
  registerPublicCloudRoutes(
    app,
    new PublicCloudAccounts(
      runtime.devices.publicAccounts,
      runtime.secrets,
      {},
    ),
    requireAdmin,
  );
  const enrollmentStore = runtime.devices.enrollments;
  const enrollmentOrigin = config.HITCHLET_ENROLLMENT_ORIGIN;
  const addressStore = runtime.devices.address;
  const controllerOrigin = async () =>
    (await addressStore.controllerOrigin()) ?? enrollmentOrigin;
  const installationId = runtime.devices.installationId;
  const getDeviceSecrets = async () =>
    runtime.secrets ?? LocalSecretStore.forDevices(config.DATA_DIR);
  const getAuthority = DeviceAuthority.forInstallation(
    installationId,
    getDeviceSecrets,
  );
  const retirementStore = runtime.devices.retirements;
  const retirement =
    runtime.secrets || config.HITCHLET_DEVICE_BIN_DIR
      ? new HostRetirementService(
          retirementStore,
          enrollmentStore,
          getDeviceSecrets,
          enrollmentSsh.closeManagementSessions.bind(enrollmentSsh),
          enrollmentOrigin
            ? async (attachment, key, target, signal) =>
                enrollmentSsh.cleanRetiredHost(
                  attachment,
                  key,
                  (await controllerOrigin()) ?? enrollmentOrigin,
                  await installationId(),
                  target,
                  signal,
                )
            : undefined,
        )
      : undefined;
  registerHostEnrollmentRoutes(app, {
    requireAdmin,
    deviceEnabled: Boolean(config.HITCHLET_DEVICE_BIN_DIR),
    insecureWs: config.HITCHLET_DEVICE_INSECURE_WS,
    controllerOrigin,
    retirement,
    installationId,
  });
  if (retirement) {
    let retiring: Promise<void> | undefined;
    const reconcile = (): void => {
      retiring ??= retirement
        .reconcile()
        .catch((error: unknown) =>
          app.log.warn(
            backgroundFailureLogFields("host-retirement", error),
            "Could not reconcile host retirement",
          ),
        )
        .finally(() => {
          retiring = undefined;
        });
    };
    const timer = setInterval(reconcile, 5_000);
    timer.unref();
    app.addHook("onReady", async () => {
      reconcile();
    });
    app.addHook("onClose", async () => {
      clearInterval(timer);
      await retiring;
    });
  }
  const { desktopAssets, vmEngineAssets, engineDeployments, vmEngineSetup } =
    registerEngineServices(app, config, runtime.devices, runtime, requireAdmin);
  const journalFor = registerManagementJournal(
    app,
    identify,
    requireAdmin,
    maintenanceHolds,
    managementAuthorization,
    managementJournal,
  );
  registerManagementRoutes(
    app,
    managementAuthorization,
    managementJournal,
    (r, write) => identify(r, write),
    requireAdmin,
  );
  registerSystemRoutes(app, requireAdmin, runtime.management);
  const connections: DeviceConnections = new DeviceConnections(
    new FileDeviceTargets(
      config.HITCHLET_DEVICE_TARGETS_FILE ??
        join(config.DATA_DIR, ".device-targets.json"),
    ),
    (target) =>
      followDeviceTarget(
        target,
        runtime.devices.session,
        deviceChannels,
        (message) => app.log.warn({ identity: target.identity }, message),
        () => connections.retired(target),
        getAuthority,
      ),
  );
  app.addHook("onReady", () => connections.start());
  app.addHook("preClose", () => connections.close());
  const allowFirstEnrollment = (identity: string) =>
    Boolean(config.HITCHLET_DEVICE_BIN_DIR && !connections.hasTarget(identity));
  if (config.HITCHLET_DEVICE_BIN_DIR && !config.HITCHLET_DEVICE_INSECURE_WS) {
    registerManagementListener(app, {
      controllerOrigin,
      host: config.HOST,
      authority: getAuthority,
      session: runtime.devices.session,
      channels: deviceChannels,
      allowEnrollment: (identity, hash) =>
        enrollmentStore.allowsDeviceCertificate(
          identity,
          hash,
          allowFirstEnrollment(identity),
        ),
      allowFirstEnrollment,
      connected: (identity) =>
        connections.observedInbound(identity, () =>
          app.log.warn("Device address update failed"),
        ),
    });
  }
  const deploy = sshDeployment({
    directory: config.HITCHLET_DEVICE_BIN_DIR,
    authority: getAuthority,
    allowFirstUse:
      config.HITCHLET_DEVICE_SSH_TRUST_ON_FIRST_USE === "true" ||
      (config.HITCHLET_DEVICE_SSH_TRUST_ON_FIRST_USE === undefined &&
        config.EXECUTION_MODE === "simulator"),
    installationId,
  });
  registerDeviceChannelRoutes(app, {
    connections,
    enrollmentId: async (identity) =>
      (await enrollmentStore.find(identity, "device"))?.id,
    enrollOverSsh: (input) =>
      enrollOverSsh(input, {
        deploy,
        connections,
        find: (identity) => enrollmentStore.find(identity, "device"),
      }),
    insecureWs: config.HITCHLET_DEVICE_INSECURE_WS,
    selfEnrollment: Boolean(
      config.HITCHLET_DEVICE_BIN_DIR || config.HITCHLET_DEVICE_TARGETS_FILE,
    ),
    deviceInventory: enrollmentStore.deviceInventory.bind(enrollmentStore),
    session: runtime.devices.session,
    binaryDirectory: config.HITCHLET_DEVICE_BIN_DIR,
    ...(vmEngineAssets ? { vmEngineAssets } : {}),
    ...(desktopAssets ? { desktopAssets } : {}),
    deviceChannels,
    engines: engineDeployments,
    requireAdmin,
  });
  const { store: energyStore, plugs: outlets } = runtime.energy;
  const plugs = new SmartPlugs(
    outlets,
    [new MiioNetwork(outlets, deviceChannels, Date.now)],
    runtime.secrets,
    Date.now,
  );
  const power = new DevicePower(energyStore, deviceChannels, plugs);
  const allocationTargets = runtime.energy.allocations;
  const allocationsPower = new AllocationPower(
    allocationTargets,
    power,
    directDocker,
    deviceVmRuntime,
    runtime.secrets,
  );
  registerPowerRoutes(app, power, allocationsPower, requireAdmin);
  let pendingEnergy: Promise<void> | undefined;
  const checkEnergy = () => {
    if (pendingEnergy) return;
    pendingEnergy = Promise.all([power.tick(), allocationsPower.recover()])
      .then(() => undefined)
      .catch((error) =>
        app.log.warn({ err: error }, "Environment power observation failed"),
      )
      .finally(() => {
        pendingEnergy = undefined;
      });
  };
  const energyTimer = setInterval(checkEnergy, 5000);
  energyTimer.unref();
  app.addHook("onClose", async () => {
    clearInterval(energyTimer);
    await pendingEnergy;
  });
  registerInventoryRoutes(
    app,
    identify,
    requireAdmin,
    admin,
    maintenanceHolds,
    enrollmentStore,
    addressStore,
    enrollmentOrigin,
  );
  registerProfileRoutes(app, requireAdmin, admin, journalFor);
  registerImageCommands(
    app,
    identify,
    requireAdmin,
    admin,
    managementAuthorization,
  );
  const findMachine = (id: string) => enrollmentStore.find(id, "machine");
  const desktop = runtime.secrets
    ? new DeviceDesktop({
        findMachine,
        secrets: runtime.secrets,
        channels: deviceChannels,
        transport: new NativeDesktopTransport(enrollmentSsh),
      })
    : undefined;
  const deviceTargets = new DeviceTargets({
    findMachine,
    listDevices: retirementStore.list.bind(retirementStore),
    isAdmin: hasFullAdminAccess,
    ...(desktop ? { desktop } : {}),
  });
  const leaseRemote =
    directDocker && runtime.secrets && runtime.tenant.desktopTools
      ? createLeaseRemoteServices({
          store: runtime.tenant.remote,
          access: leaseAccess,
          allocations: allocationTargets,
          docker: directDocker,
          secrets: runtime.secrets,
          tools: runtime.tenant.desktopTools,
        })
      : undefined;
  registerRemoteRoutes(
    app,
    identify,
    new RemoteTargets(
      deviceTargets,
      new LeaseTargets({
        tickets: ticketOperations.queries,
        leases: leaseAccess,
        hasLeaseSecrets: !!runtime.secrets,
        ...(leaseRemote ? { remote: leaseRemote } : {}),
      }),
    ),
    access,
    desktop,
    runtime.consoleCredentials,
    leaseRemote,
  );
  const logEngineEnvironmentFailure = (error: unknown) =>
    app.log.warn(
      backgroundFailureLogFields("engine-environment-recovery", error),
      "Could not continue the host container request",
    );
  const engineEnvironments = new EngineEnvironments(
    runtime.devices.engineEnvironments,
    engineDeployments,
    ticketOperations,
    logEngineEnvironmentFailure,
    Date.now,
    vmEngineSetup,
  );
  let engineEnvironmentRecovery: Promise<void> | undefined;
  let engineEnvironmentsClosing = false;
  const reconcileEngineEnvironments = () => {
    if (
      engineEnvironmentsClosing ||
      (runtime.recoveryState?.() ?? "ready") !== "ready"
    )
      return;
    engineEnvironmentRecovery ??= engineEnvironments
      .reconcile()
      .catch(logEngineEnvironmentFailure)
      .finally(() => {
        engineEnvironmentRecovery = undefined;
      });
  };
  registerEngineEnvironmentRoutes(
    app,
    engineEnvironments,
    requireAdmin,
    reconcileEngineEnvironments,
  );
  const engineEnvironmentTimer = setInterval(
    reconcileEngineEnvironments,
    2_500,
  );
  engineEnvironmentTimer.unref();
  app.addHook("onReady", async () => reconcileEngineEnvironments());
  app.addHook("onClose", async () => {
    engineEnvironmentsClosing = true;
    clearInterval(engineEnvironmentTimer);
    await engineEnvironmentRecovery;
  });
  const hypervUbuntu = new HyperVUbuntuService(
    runtime.devices.hypervUbuntu,
    configuredExecutionModes(config.EXECUTION_MODE),
    ticketOperations,
    Date.now,
    directDocker
      ? (allocationId) => directDocker.discoverHyperVGuest(allocationId)
      : undefined,
  );
  registerHyperVUbuntuRoutes(app, hypervUbuntu, requireAdmin);
  const ticketProofStore = runtime.tenant.proofs;
  registerTicketRoutes(app, {
    applications: ticketOperations,
    delegations: ticketOperations.delegations,
    endings: ticketOperations,
    queries: ticketOperations.queries,
    readyInventory: new TicketReadyInventoryReader(
      ticketProofStore,
      resourceManifest,
    ),
    cleanupProof: new TicketCleanupProofReader(
      ticketProofStore,
      resourceManifest,
    ),
    identify,
    eventReader,
    ...(runtime.recoveryState ? { recoveryState: runtime.recoveryState } : {}),
  });
  if (runtime.tenant.storage)
    registerStorageRoutes(app, identify, runtime.tenant.storage);
  registerSessionRoutes(app, identify, auth);
  registerEnvironmentRoutes(app, {
    identify,
    environmentQueries,
    inspectDocker: async (id) => {
      if (!directDocker) return null;
      try {
        const target = await allocationTargets.target(id);
        if (target.provider !== "docker") return null;
        return await (
          await dockerAllocationRuntime(directDocker, target)
        ).inspection();
      } catch {
        return null;
      }
    },
    hasFullAdminAccess,
    managementAuthorization,
  });
  registerToolPackRoutes(app, identify, tools, runtime.recoveryState);
  if (directDocker)
    registerLeaseMemoryRoutes(
      app,
      identify,
      new LeaseMemory(runtime.tenant.memory, runtime.tenant.bindings, {
        async open(target, binding) {
          return new DockerLeaseMemoryRuntime(
            await directDocker.forRevision(binding.revisionId),
            { ...target, engineId: binding.nativeEngineId },
          );
        },
      }),
      runtime.recoveryState,
    );
  if (directDocker) {
    const profiler = new DockerLeaseProfile(allocationTargets, directDocker);
    const monitoring = new LeaseMonitoringService(
      runtime.tenant.monitoring,
      (target) => profiler.supports(target),
      leaseAccess,
      (row, enabled) => profiler.sample(row, enabled),
      (error) =>
        app.log.warn(
          { errorName: error instanceof Error ? error.name : "Error" },
          "Lease monitoring reconciliation failed",
        ),
    );
    registerLeaseMonitoringRoutes(
      app,
      monitoring,
      identify,
      hasFullAdminAccess,
    );
  }
  registerTicketAccessRoutes(app, identify, {
    access: config.EXECUTION_MODE === "disabled" ? undefined : access,
    consoleService,
    consoleCredentials: runtime.consoleCredentials,
  });
  registerImageQueries(
    app,
    identify,
    requireAdmin,
    admin,
    managementAuthorization,
    imageQueries,
  );
  registerEventRoutes(app, identify, eventReader);
}
