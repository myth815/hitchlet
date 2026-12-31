import { SQLiteCheckoutStorage } from "@hitchlet/sqlite/checkout-storage";
import { randomUUID } from "node:crypto";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import { runtimeClient } from "../providers/runtime/runtime-credentials.js";
import { roleScopes } from "@hitchlet/access";
import { configureLogto } from "../../entrypoints/http/identity/logto.js";
import type { Storage } from "@hitchlet/sqlite";
import { SQLiteInstallationStore } from "@hitchlet/sqlite";
import { SQLiteIdentityStore } from "@hitchlet/sqlite/identity";
import {
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
  SQLiteEngineDeploymentStore,
  SQLiteEngineRetirementStore,
  SQLiteEngineEnvironmentStore,
  SQLiteVmEngineSetupStore,
  SQLitePublicCloudAccountStore,
} from "@hitchlet/sqlite/inventory";
import {
  SQLiteAllocationPower,
  SQLiteHyperVUbuntuStore,
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
  SQLiteLeaseRemoteStore,
  SQLiteLeaseMemory,
} from "@hitchlet/sqlite/execution";
import { SQLiteEnvironmentReadStore } from "@hitchlet/sqlite/environments";
import {
  SQLiteImageReadStore,
  SQLiteArtifactSourceStore,
} from "@hitchlet/sqlite/images";
import { SQLiteResourceEventSource } from "@hitchlet/sqlite/resource-events";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import {
  SQLiteLeaseMonitoring,
  SQLiteSystemProfiles,
} from "@hitchlet/sqlite/lease-monitoring";
import {
  SQLiteMaintenanceHoldStore,
  SQLiteEnergyStore,
} from "@hitchlet/sqlite/maintenance";
import { SQLiteTicketProofStore } from "@hitchlet/sqlite/tickets";
import { EnvironmentQueries } from "@hitchlet/environments";
import { ImageQueries } from "@hitchlet/images";
import { ResourceEventHistory } from "@hitchlet/audit";
import { ConsoleService } from "@hitchlet/access";
import { LeaseTiming } from "@hitchlet/leases";
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { Authenticator } from "../../entrypoints/http/http-authenticator.js";
import { createInventoryAdmin } from "./inventory.js";
import { approveRecovery } from "../../workflows/maintain-controller/controller-recovery.js";
import { createMaintenanceService } from "./maintenance.js";
import type { MaintenanceService } from "../../workflows/maintain-controller/maintenance.js";
import { DeviceChannels } from "../../entrypoints/device-channel/channels.js";
import { DeviceVmRuntime } from "../providers/runtime/device-vm-runtime.js";
import { DockerRegistryRelays } from "../providers/runtime/docker-registry-relays.js";
import { DeviceDockerChannels } from "../providers/runtime/device-docker-channels.js";
import { DockerSshConnections } from "../providers/runtime/docker-connections.js";
import { DockerVncTools } from "../providers/runtime/runtime-tool-packs.js";
import { createLeaseAccess } from "./access.js";
import { SQLiteToolActivationStore } from "@hitchlet/sqlite/tooling";
import { SQLiteAdminCommandStore } from "@hitchlet/sqlite/audit";
import { SQLiteRecoveryStore } from "@hitchlet/sqlite/maintenance";
import { createToolPackActivations } from "../access/tool-packs.js";
import { configuredExecutionModes } from "../providers/execution-registry.js";
import { createManagementService } from "./management.js";
import { createTicketService } from "./tickets.js";
import { deviceSessionPorts } from "./device-session.js";
import type { Config } from "../config.js";
import type { ControllerServices } from "../controller-services.js";
import type { ControllerOptions } from "../controller-options.js";

/** Bind operator identity, maintenance and management to the same ledger. */
function management(
  storage: Storage,
  config: Config,
  options: ControllerOptions,
  tickets: ControllerServices["tenant"]["ticketOperations"],
  deviceVmRuntime: DeviceVmRuntime,
): ControllerServices["management"] {
  const identities = new SQLiteIdentityStore(storage);
  const maintenance = options.maintenance ?? createMaintenance(storage, config);
  return {
    auth: new Authenticator(
      identities,
      config.HITCHLET_LOGTO && configureLogto(config.HITCHLET_LOGTO),
    ),
    maintenance,
    managementJournal: new SQLiteAdminCommandStore(storage),
    managementAuthorization: createManagementService(
      storage,
      {
        preview: tickets.catalogPreview,
        queries: tickets.queries,
        ...(options.checkoutWorkspaceTemplates
          ? { workspaceTemplates: options.checkoutWorkspaceTemplates }
          : {}),
        ...(options.managedNetworks
          ? { managedNetworks: options.managedNetworks }
          : {}),
      },
      Date.now,
      deviceVmRuntime,
      {
        human: Object.values(config.HITCHLET_LOGTO?.humans ?? {}),
        service: Object.values(config.HITCHLET_LOGTO?.machines ?? {})
          .filter(({ scopes }) =>
            roleScopes("admin").every((scope) => scopes.includes(scope)),
          )
          .map(({ consumerId }) => consumerId),
      },
    ),
    holds: new SQLiteMaintenanceHoldStore(storage),
    approveRecovery: approveRecovery.bind(
      undefined,
      new SQLiteRecoveryStore(storage),
    ),
  };
}

/** Use one device channel and one enrolled runtime for all native operations. */
export function createDeviceActions(
  storage: Storage,
  config: Config,
  options: ControllerOptions,
): ControllerServices["devices"] {
  const enrollmentSsh = new HostEnrollmentSshConnection();
  const deviceChannels =
    options.deviceChannels ?? new DeviceChannels(options.reportEvent);
  const deviceDockerChannels = new DeviceDockerChannels(deviceChannels);
  const registryStore = new SQLiteArtifactSourceStore(storage);
  const registryRelays =
    options.secrets && !config.HITCHLET_DEVICE_INSECURE_WS
      ? new DockerRegistryRelays(
          registryStore,
          options.secrets,
          deviceChannels,
          options.reportEvent,
        )
      : undefined;
  const deviceVmRuntime =
    options.deviceVmRuntime ??
    new DeviceVmRuntime(
      new SQLiteProviderConnectionStore(storage),
      deviceChannels,
    );
  const directDocker = options.secrets
    ? new DockerSshConnections(
        new SQLiteProviderConnectionStore(storage),
        new SQLiteRuntimeBindings(storage),
        options.secrets,
        enrollmentSsh,
        deviceDockerChannels,
        { devices: deviceVmRuntime },
        registryRelays,
      )
    : undefined;
  const admin = createInventoryAdmin(storage, {
    deviceVmRuntime,
    readSecret: options.secrets?.get.bind(options.secrets),
    tartFactsForRevision: options.tartFactsForRevision,
    hyperVFactsForRevision: options.hyperVFactsForRevision,
    enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    dockerFactsForRevision: directDocker?.probe.bind(directDocker),
    ...(options.secrets
      ? {
          dockerStorageAt: async (target, location) => {
            const profile = NodeRuntimeConfigSchema.parse(
              target.config.runtimeProfile,
            );
            const result = await runtimeClient(
              profile,
              options.secrets!,
              undefined,
              await directDocker!.runtimeStreamForRevision(
                target.connectionRevisionId,
                profile.runtimeAgent,
              ),
            ).engineWorkspace({
              action: "probe",
              requestId: randomUUID(),
              installationId: target.installationId,
              runtimeIdentityId: target.runtimeIdentityId,
              nativeEngineId: target.nativeEngineId,
              location,
            });
            return result.action === "probe" ? result.location : undefined;
          },
        }
      : {}),
  });
  const address = new SQLiteInstallationStore(storage);
  const enrollments = new SQLiteHostEnrollmentStore(storage);
  const profiles = new SQLiteSystemProfiles(storage);
  return {
    enrollmentSsh,
    deviceChannels,
    deviceDockerChannels,
    deviceVmRuntime,
    directDocker,
    admin,
    enrollments,
    profiles,
    address,
    async installationId() {
      const installation = await address.read();
      if (!installation)
        throw new Error("Controller installation not initialized");
      return installation.installationId;
    },
    session: deviceSessionPorts(enrollments, profiles),
    artifactSources: registryRelays ?? registryStore,
    publicAccounts: new SQLitePublicCloudAccountStore(storage),
    retirements: new SQLiteHostRetirementStore(storage),
    connections: new SQLiteProviderConnectionStore(storage),
    deployments: new SQLiteEngineDeploymentStore(storage),
    vmSetup: new SQLiteVmEngineSetupStore(storage),
    engineDirectory: new SQLiteEngineRetirementStore(storage),
    engineEnvironments: new SQLiteEngineEnvironmentStore(storage),
    hypervUbuntu: new SQLiteHyperVUbuntuStore(storage),
  };
}

/** Compose the original ticket operations, authorization and delivery reads. */
function tenant(
  storage: Storage,
  config: Config,
  options: ControllerOptions,
  installationId: () => Promise<string>,
): ControllerServices["tenant"] {
  const checkoutStorage = new (class extends SQLiteCheckoutStorage {
    private async archiveStatus(
      owner: string,
      resource: import("@hitchlet/contracts").StorageResourceRef,
    ) {
      const operation = await this.archiveOperation(owner, resource);
      return {
        available: options.storageArchiveAvailable === true,
        operation: operation
          ? { id: operation.id, state: operation.state }
          : null,
      };
    }
    override async getOperation(owner: string, id: string) {
      const operation = await super.getOperation(owner, id);
      return operation.kind === "archive"
        ? {
            ...operation,
            archiveAvailable: options.storageArchiveAvailable === true,
          }
        : operation;
    }
    override async getVersion(owner: string, id: string) {
      const view = await super.getVersion(owner, id);
      return {
        ...view,
        archive: await this.archiveStatus(owner, {
          kind: "version",
          versionId: id,
        }),
      };
    }
    override async getCheckout(owner: string, id: string) {
      const view = await super.getCheckout(owner, id);
      return {
        ...view,
        archive: await this.archiveStatus(owner, {
          kind: "checkout",
          checkoutId: id,
        }),
      };
    }
    override async release(
      ...args: Parameters<SQLiteCheckoutStorage["release"]>
    ) {
      const result = await super.release(...args);
      if (result.state === "completed") options.onStorageRelease?.();
      return result;
    }
    override async archive(
      ...args: Parameters<SQLiteCheckoutStorage["archive"]>
    ) {
      const result = await super.archive(
        args[0],
        args[1],
        args[2],
        options.storageArchiveAvailable === true,
      );
      if (result.state !== "completed") options.onStorageArchive?.();
      return result;
    }
    override async retry(...args: Parameters<SQLiteCheckoutStorage["retry"]>) {
      const result = await super.retry(...args);
      if (result.kind === "archive" && result.state !== "completed")
        options.onStorageArchive?.();
      return result;
    }
  })(storage, options.checkoutContent);
  const ticketOperations = createTicketService({
    storage,
    checkoutStorage,
    ...(options.checkoutRegistryStagePlacement && {
      checkoutRegistryStagePlacement: options.checkoutRegistryStagePlacement,
    }),
    enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    ...(options.workspaces ? { workspaces: options.workspaces } : {}),
    ...(options.ticketEvents ? { events: options.ticketEvents } : {}),
    ...(options.managedNetworks
      ? { managedNetworks: options.managedNetworks }
      : {}),
  });
  const leaseAccess = new SQLiteLeaseAccessReadStore(storage);
  const registry = config.HITCHLET_TOOL_PACKS_JSON ?? {};
  return {
    storage: checkoutStorage,
    ticketOperations,
    leaseAccess,
    environmentQueries: new EnvironmentQueries(
      new SQLiteEnvironmentReadStore(storage),
    ),
    imageQueries: new ImageQueries(new SQLiteImageReadStore(storage)),
    eventReader: new ResourceEventHistory(
      new SQLiteResourceEventSource(storage),
    ),
    access: createLeaseAccess(storage, leaseAccess, Date.now, options.secrets),
    consoleService: options.console
      ? new ConsoleService(leaseAccess, options.console, new LeaseTiming())
      : undefined,
    tools:
      options.mountToolPack &&
      (options.resolveToolPack || Object.keys(registry).length > 0)
        ? createToolPackActivations(
            new SQLiteToolActivationStore(storage),
            leaseAccess,
            registry,
            options.mountToolPack,
            options.resolveToolPack,
            options.unmountToolPack,
          )
        : undefined,
    proofs: new SQLiteTicketProofStore(storage),
    remote: new SQLiteLeaseRemoteStore(storage),
    desktopTools: options.secrets
      ? new DockerVncTools(
          new SQLiteRuntimeBindings(storage),
          options.secrets,
          installationId,
        )
      : undefined,
    memory: new SQLiteLeaseMemory(storage),
    bindings: new SQLiteRuntimeBindings(storage),
    monitoring: new SQLiteLeaseMonitoring(storage),
  };
}

/**
 * Binds a serving ledger to the Controller's application capabilities.
 * @param storage - Single selected worker for the current installation.
 * @param config - Controller configuration.
 * @param options - Native effects and shared lifecycle signals.
 * @returns The application groups used by route registration.
 */
export function sqliteApplication(
  storage: Storage,
  config: Config,
  options: ControllerOptions & { devices?: ControllerServices["devices"] },
): ControllerServices {
  const device =
    options.devices ?? createDeviceActions(storage, config, options);
  const consumer = tenant(storage, config, options, device.installationId);
  const energy = new SQLiteEnergyStore(storage);
  return {
    ...(options.recoveryState ? { recoveryState: options.recoveryState } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.dockerEngineDeployment
      ? { dockerEngineDeployment: options.dockerEngineDeployment }
      : {}),
    ...(options.consoleCredentials
      ? { consoleCredentials: options.consoleCredentials }
      : {}),
    devices: device,
    tenant: consumer,
    management: management(
      storage,
      config,
      options,
      consumer.ticketOperations,
      device.deviceVmRuntime,
    ),
    energy: {
      store: energy,
      plugs: energy.plugs,
      allocations: new SQLiteAllocationPower(storage),
    },
  };
}

/** Binds the serving maintenance coordinator before the initial disk sample. */
export function createMaintenance(
  storage: Storage,
  config: Config,
): MaintenanceService {
  return createMaintenanceService(
    storage,
    config.DATA_DIR,
    {
      lowWaterMiB: config.DISK_LOW_WATER_MIB,
      reserveMiB: config.DISK_RESERVE_MIB,
    },
    Date.now,
    undefined,
    {
      dailyCopies: config.BACKUP_DAILY_COPIES,
      weeklyCopies: config.BACKUP_WEEKLY_COPIES,
    },
  );
}
