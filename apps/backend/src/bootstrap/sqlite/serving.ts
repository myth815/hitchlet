import { readFile as readWorkspaceTemplates } from "node:fs/promises";
import type { FastifyBaseLogger } from "fastify";
import { SQLiteProjectWorkspaces } from "@hitchlet/sqlite";
import {
  ProjectWorkspaces,
  WorkspaceTemplatesSchema,
} from "../../workflows/manage-workspace/project-workspaces.js";
import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import { ManagedNetworks } from "../../workflows/manage-network/managed-networks.js";
import { DeviceProjectDirectory } from "../network/device-project-directory.js";
import { DeviceProjectServices } from "../network/device-project-services.js";
import { openNetBirdGateway } from "../network/netbird.js";
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteRuntimeBindings,
  SQLiteProviderConnectionStore,
} from "@hitchlet/sqlite/execution";
import { SQLiteAccessMaterialStore } from "@hitchlet/sqlite/access";
import {
  recoveryControlsReady,
  replaceRuntimeDiskObservations,
} from "@hitchlet/sqlite/maintenance";
import { SQLiteInstallationStore } from "@hitchlet/sqlite";
import {
  SQLiteLeaseAccessReadStore,
  ConsoleCredentialStore,
  SQLiteConsoleCredentialIdempotencyStore,
} from "@hitchlet/sqlite/access";
import { SQLiteImageCacheStore } from "@hitchlet/sqlite/images";
import { ConsoleCredentialService } from "@hitchlet/access";
import { LeaseTiming } from "@hitchlet/leases";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import type { Config } from "../config.js";
import type { buildApp } from "../storage.js";
import type {
  ControllerOptions,
  ReportControllerEvent,
} from "../controller-options.js";
import { LocalSecretStore } from "../local-secret-store.js";
import { DeviceChannels } from "../../entrypoints/device-channel/channels.js";
import { DeviceVmRuntime } from "../providers/runtime/device-vm-runtime.js";
import {
  createHyperVCredentialExecutor,
  createHyperVConsoleExecutor,
} from "../providers/hyperv/hyperv-console.js";
import { createDockerExecution } from "../providers/runtime/docker-runtime.js";
import { createDockerCheckoutComposition } from "../providers/runtime/docker-checkout-runtime.js";
import { createVmRegistryStaging } from "../providers/runtime/vm-registry-staging.js";
import { createDockerRegistryStagePlacement } from "../providers/runtime/docker-registry-stage-placement.js";
import { createDockerRegistryStagePort } from "../providers/runtime/docker-registry-staging.js";
import { SQLiteCheckoutStaging } from "@hitchlet/sqlite/checkout-staging";
import { createDockerCheckoutContent } from "../providers/runtime/docker-checkout-content.js";
import { createRegistryCheckoutContent } from "../providers/runtime/registry-checkout-content.js";
import { createVmCheckoutContent } from "../providers/runtime/vm-checkout-content.js";
import { createCheckoutContentSelection } from "../providers/runtime/checkout-content-selection.js";
import { createCheckoutRegistryTargets } from "../providers/runtime/checkout-registry-targets.js";
import { createCheckoutArchiveServing } from "../providers/runtime/checkout-archive-serving.js";
import { createDockerSystemArchiveLineagePort } from "../providers/runtime/docker-system-archive-serving.js";
import type { CheckoutContentPort } from "@hitchlet/sqlite/checkout-storage";
import { createTartExecutionComposition } from "./tart-runtime-composition.js";
import { createHyperVExecutionComposition } from "./hyperv-runtime-composition.js";
import { confirmHyperVCheckoutReplicaAbsent } from "../providers/hyperv/hyperv-checkout-operations.js";
import {
  hyperVRuntimeFactsForRevision,
  tartRuntimeFactsForRevision,
} from "../providers/runtime/runtime-credentials.js";
import {
  attachDockerToolPack,
  detachDockerToolPack,
  resolveDockerToolPack,
} from "../providers/runtime/runtime-tool-packs.js";
import { createDeviceActions, createMaintenance } from "./application.js";
import { createOperationWorker } from "./operation-worker.js";
import { createConsumerTicketLifecycle } from "./consumer-ticket-lifecycle.js";
import { createTicketService } from "./tickets.js";
import { createLeaseService } from "./leases.js";
import { CheckoutNativeAuthority } from "../../workflows/manage-storage/checkout-native-authority.js";
import { CheckoutReclaimCoordinator } from "../../workflows/manage-storage/checkout-reclaim.js";
import { CheckoutQualificationCoordinator } from "../../workflows/manage-storage/checkout-qualification.js";
import { CheckoutReturnCoordinator } from "../../workflows/manage-storage/checkout-return.js";

/** Runtime effects bound to the original installation and current credential store. */
function toolEffects(
  bindings: SQLiteRuntimeBindings,
  secrets: LocalSecretStore,
  installationId: () => Promise<string>,
): Pick<
  ControllerOptions,
  "mountToolPack" | "unmountToolPack" | "resolveToolPack"
> {
  return {
    async mountToolPack(target, digest, operationId, toolId, revalidate) {
      await attachDockerToolPack(
        bindings,
        secrets,
        await installationId(),
        target,
        digest,
        operationId,
        toolId,
        revalidate,
      );
    },
    async unmountToolPack(target, operationId, toolId, revalidate) {
      await detachDockerToolPack(
        bindings,
        secrets,
        await installationId(),
        target,
        toolId,
        operationId,
        revalidate,
      );
    },
    async resolveToolPack(target, toolId, revalidate) {
      return resolveDockerToolPack(
        bindings,
        secrets,
        await installationId(),
        target,
        toolId,
        revalidate,
      );
    },
  };
}

/**
 * Opens application capabilities for the serving process, sharing one native channel and ledger.
 * @param storage - Selected ledger.
 * @param config - Controller configuration.
 * @param ticketEvents - Durable operation wake-up notifications.
 * @param http - Route assembly for this installation.
 * @returns Available controls and their single close operation.
 */
export async function sqliteController(
  storage: Storage,
  config: Config,
  ticketEvents: TicketLifecycleEvents,
  http: typeof buildApp,
) {
  const installations = new SQLiteInstallationStore(storage);
  const runtimeBindings = new SQLiteRuntimeBindings(storage);
  const checkoutReturn = new CheckoutReturnCoordinator(storage);
  const workerOptions = {
    storage,
    engineIoConcurrency: config.ENGINE_IO_CONCURRENCY,
  };
  const maintenance = createMaintenance(storage, config);
  const secrets = config.HITCHLET_SECRET_KEY_FILE
    ? await LocalSecretStore.open(
        config.DATA_DIR,
        config.HITCHLET_SECRET_KEY_FILE,
      )
    : undefined;
  let log: FastifyBaseLogger | undefined;
  const reclaim = new CheckoutReclaimCoordinator(storage, () =>
    log?.warn("Native Storage reclamation deferred"),
  );
  const nativeAuthority = new CheckoutNativeAuthority(storage, reclaim);
  const qualification = new CheckoutQualificationCoordinator(
    storage,
    (nodeId) => log?.warn({ nodeId }, "Native checkout qualification deferred"),
  );
  const bindCheckoutProviders = (
    providers: Parameters<typeof checkoutReturn.bindProviders>[0],
  ) => {
    checkoutReturn.bindProviders(providers);
    qualification.bindProviders(providers);
    reclaim.bindProviders(providers);
  };
  let archive: ReturnType<typeof createCheckoutArchiveServing> | undefined;
  const reportEvent: ReportControllerEvent = (event) => {
    log?.info(event, event.event);
    if (event.event === "device.control" && event.phase === "connected")
      archive?.wake(true);
  };
  const deviceChannels = new DeviceChannels(reportEvent);
  const registryTargets = config.HITCHLET_STORAGE_REGISTRY_TARGETS_FILE
    ? await createCheckoutRegistryTargets(
        storage,
        secrets,
        config.HITCHLET_STORAGE_REGISTRY_TARGETS_FILE,
      ).catch(() => {
        process.emitWarning(
          "Configured Storage Registry targets are unavailable",
        );
        return undefined;
      })
    : undefined;
  if (registryTargets) reclaim.bindRegistry(registryTargets.reclaim);
  const checkoutStaging = new SQLiteCheckoutStaging(storage);
  const checkoutRegistryStagePlacement = registryTargets
    ? createDockerRegistryStagePlacement(
        storage,
        deviceChannels,
        registryTargets,
      )
    : undefined;
  const dockerRegistryStage = registryTargets
    ? createDockerRegistryStagePort(
        storage,
        deviceChannels,
        registryTargets,
        checkoutStaging.recordStagedReplicas.bind(checkoutStaging),
        checkoutStaging.readStagedReplicas.bind(checkoutStaging),
        checkoutStaging.prepareStagedReplica.bind(checkoutStaging),
        checkoutStaging.readStageCleanup.bind(checkoutStaging),
        checkoutStaging.recordStageCleanup.bind(checkoutStaging),
      )
    : undefined;
  const vmRegistryStage = createVmRegistryStaging(
    storage,
    deviceChannels,
    registryTargets,
    checkoutStaging,
  );
  checkoutReturn.bindVmRegistryStage(vmRegistryStage);
  reclaim.bindStagedDependencies(vmRegistryStage.reclaimRetained);
  archive = registryTargets
    ? createCheckoutArchiveServing(
        storage,
        deviceChannels,
        registryTargets,
        () => log?.warn("Storage archive reconciliation deferred"),
        config.HITCHLET_STORAGE_ARCHIVE_CONCURRENCY,
        createDockerSystemArchiveLineagePort(storage, registryTargets, secrets),
      )
    : undefined;
  const deviceVmRuntime = new DeviceVmRuntime(
    new SQLiteProviderConnectionStore(storage),
    deviceChannels,
  );
  const networkStore = new SQLiteManagedNetworks(storage);
  const gateway = config.HITCHLET_NETBIRD_CONFIG_FILE
    ? await openNetBirdGateway(
        config.HITCHLET_NETBIRD_CONFIG_FILE,
        networkStore.claimEffect.bind(networkStore),
      )
    : undefined;
  const projectServices = gateway?.endpoints.usesDeviceRelay
    ? new DeviceProjectServices(networkStore, gateway, deviceChannels)
    : undefined;
  const managedNetworks = new ManagedNetworks(
    networkStore,
    gateway,
    projectServices,
    gateway?.endpoints.directory
      ? new DeviceProjectDirectory(deviceChannels)
      : undefined,
  );
  const workspaces = new ProjectWorkspaces(
    new SQLiteProjectWorkspaces(storage),
    config.HITCHLET_WORKSPACE_TEMPLATES_FILE
      ? WorkspaceTemplatesSchema.parse(
          JSON.parse(
            await readWorkspaceTemplates(
              config.HITCHLET_WORKSPACE_TEMPLATES_FILE,
              "utf8",
            ),
          ),
        )
      : [],
  );
  const options: ControllerOptions = {
    managedNetworks,
    workspaces,
    deviceChannels,
    deviceVmRuntime,
    maintenance,
    ticketEvents,
    reportEvent,
    ...(checkoutRegistryStagePlacement && { checkoutRegistryStagePlacement }),
    onStorageRelease: () => reclaim.wake(),
    onStorageArchive: () => archive?.wake(),
    storageArchiveAvailable: archive !== undefined,
    ...(secrets
      ? {
          secrets,
          tartFactsForRevision: (input) =>
            tartRuntimeFactsForRevision(input, secrets, deviceVmRuntime),
          hyperVFactsForRevision: (input) =>
            hyperVRuntimeFactsForRevision(input, secrets, deviceVmRuntime),
        }
      : {}),
  };
  const devices = createDeviceActions(storage, config, options);
  const localCheckout = devices.directDocker
    ? createDockerCheckoutContent(storage, devices.directDocker)
    : undefined;
  const registryCheckout = registryTargets
    ? createRegistryCheckoutContent(
        storage,
        registryTargets.repository,
        registryTargets.acquireRepositories,
      )
    : undefined;
  const vmCheckout = createVmCheckoutContent(nativeAuthority, deviceChannels);
  const checkoutContent = createCheckoutContentSelection(
    [localCheckout, vmCheckout].filter(
      (port): port is CheckoutContentPort => !!port,
    ),
    registryCheckout,
  );
  const consoleCredentials = secrets
    ? new ConsoleCredentialService(
        new ConsoleCredentialStore(storage),
        new SQLiteConsoleCredentialIdempotencyStore(storage),
        new SQLiteLeaseAccessReadStore(storage),
        secrets,
        createHyperVCredentialExecutor(
          new SQLiteLeaseAccessReadStore(storage),
          secrets,
          devices.deviceVmRuntime,
        ),
        new LeaseTiming(),
        config.HITCHLET_CONSOLE_PASSWORDS,
      )
    : undefined;
  const native: ControllerOptions = secrets
    ? {
        console: createHyperVConsoleExecutor(
          new SQLiteLeaseAccessReadStore(storage),
          secrets,
          devices.deviceVmRuntime,
        ),
        ...(consoleCredentials ? { consoleCredentials } : {}),
        ...(checkoutContent && { checkoutContent }),
        ...toolEffects(runtimeBindings, secrets, devices.installationId),
      }
    : checkoutContent
      ? { checkoutContent }
      : {};
  return {
    installations,
    devices,
    maintenance,
    secrets,
    consoleCredentials,
    recoveryControlsReady: () => recoveryControlsReady(storage),
    reclaimCheckoutStorage: () => {
      reclaim.wake();
      archive?.wake(true);
    },
    reconcileManagedNetworks: (signal: AbortSignal) =>
      managedNetworks.reconcile(signal),
    close: async () => {
      projectServices?.close();
      await Promise.all([
        qualification.close(),
        reclaim.close(),
        archive?.close(),
      ]);
      return storage.close();
    },
    observations: {
      imageCacheStore: new SQLiteImageCacheStore(storage),
      runtimeBindings,
      replaceDisks: replaceRuntimeDiskObservations.bind(undefined, storage),
    },
    execution: {
      bindCheckoutProviders,
      qualifyCheckoutProviders: () => qualification.observation(),
      createDockerExecution: (
        credentials: LocalSecretStore,
        epoch: number,
        ssh: NonNullable<typeof devices.directDocker>,
        limits: { lowWaterMiB: number; reserveMiB: number },
      ) =>
        createDockerExecution(
          runtimeBindings,
          new SQLiteAccessMaterialStore(storage, credentials),
          credentials,
          epoch,
          ssh,
          limits,
          createDockerCheckoutComposition(
            storage,
            checkoutReturn,
            dockerRegistryStage,
          ),
        ),
      createOperationWorker: (
        input: Omit<
          Parameters<typeof createOperationWorker>[0],
          keyof typeof workerOptions | "networkAttachments"
        >,
      ) =>
        createOperationWorker({
          ...input,
          ...workerOptions,
          networkAttachments: managedNetworks,
          storageReturn: checkoutReturn,
        }),
      createTartExecutionComposition: (
        input: Omit<
          Parameters<typeof createTartExecutionComposition>[0],
          keyof typeof workerOptions | "managedNetworks"
        >,
      ) => {
        const result = createTartExecutionComposition({
          ...input,
          ...workerOptions,
          managedNetworks,
          checkout: {
            nativeAuthority,
            open: checkoutReturn.tartOpen,
            capture: checkoutReturn.tartCapture,
            restore: async () => {
              throw new Error("Native execution restore is not qualified");
            },
          },
          storageReturn: checkoutReturn,
        });
        Object.assign(result.execution, {
          retireAccessMaterial: async (
            plan: import("@hitchlet/execution-contract").ProvisionPlan,
          ) => {
            if (
              plan.resolved.checkout?.registrySources?.length &&
              plan.cleanupAuthorization
            )
              await vmRegistryStage.cleanup(plan, "tart");
            return undefined;
          },
        });
        bindCheckoutProviders({
          ...input.otherExecutionProviders,
          tart: result.execution,
        });
        return result;
      },
      createHyperVExecutionComposition: (
        input: Omit<
          Parameters<typeof createHyperVExecutionComposition>[0],
          keyof typeof workerOptions | "managedNetworks"
        >,
      ) => {
        const result = createHyperVExecutionComposition({
          ...input,
          ...workerOptions,
          managedNetworks,
          resolveCaptureAllocation: checkoutReturn.resolveCaptureAllocation,
          resolveCheckoutProvision: checkoutReturn.hypervOpen,
          checkoutCapture: {
            readCapturePlan: checkoutReturn.readCapturePlan,
            recordCapturedReplicas: checkoutReturn.recordCapturedReplicas,
            readCommittedCheckoutAcceptance:
              checkoutReturn.readCommittedCheckoutAcceptance,
          },
          checkoutQualification: {
            readQualificationAuthority: (target, challenge) =>
              nativeAuthority.qualification(target, challenge),
          },
          checkoutReclaim: {
            readReclaimAuthority: async (grant) => {
              const current = await nativeAuthority.reclaimScope(grant);
              if (
                !current ||
                current.backendKind !== "hyperv" ||
                !current.storage?.backingId
              )
                return undefined;
              return {
                ...current,
                storage: {
                  kind: current.storage.kind,
                  path: current.storage.path,
                  backingId: current.storage.backingId,
                },
                saveFence: grant.origin.saveFence,
                releaseOperationId: grant.grantId,
                replicaId: grant.replicaId,
                locationRef: grant.locationRef,
              };
            },
            absent: confirmHyperVCheckoutReplicaAbsent,
            unknown: () => ({ kind: "unknown" }),
          },
          storageReturn: checkoutReturn,
        });
        Object.assign(result.execution, {
          retireAccessMaterial: async (
            plan: import("@hitchlet/execution-contract").ProvisionPlan,
          ) => {
            if (
              plan.resolved.checkout?.registrySources?.length &&
              plan.cleanupAuthorization
            )
              await vmRegistryStage.cleanup(plan, "hyperv");
            return undefined;
          },
        });
        bindCheckoutProviders({
          ...input.otherExecutionProviders,
          hyperv: result.execution,
        });
        return result;
      },
    },
    tenant: {
      createTicketService: (
        input: Omit<Parameters<typeof createTicketService>[0], "storage">,
      ) =>
        createTicketService({
          ...input,
          storage,
          managedNetworks,
          workspaces,
          ...(checkoutRegistryStagePlacement && {
            checkoutRegistryStagePlacement,
          }),
        }),
      createLeaseService: createLeaseService.bind(undefined, storage),
      createConsumerTicketLifecycle: createConsumerTicketLifecycle.bind(
        undefined,
        storage,
      ),
    },
    http: async (
      effects: Pick<ControllerOptions, "logStream" | "recoveryState">,
    ) => {
      const app = await http(config, {
        ...options,
        ...native,
        ...effects,
        storage,
        devices,
      });
      log = app.log;
      return app;
    },
  };
}
