import { LeaseRemoteServices } from "./remote/lease-remote.js";
import { SQLiteLeaseRemoteStore } from "@hitchlet/sqlite/execution";
import {
  AllocationPower,
  dockerAllocationRuntime,
} from "./allocation-power.js";
import { SQLiteAllocationPower } from "@hitchlet/sqlite/execution";
import { DockerDesktopAssets } from "./providers/runtime/docker-desktop-assets.js";
import { VmEngineAssets } from "./providers/runtime/vm-engine-assets.js";
import { DeviceVmRuntime } from "./providers/runtime/device-vm-runtime.js";
import { DeviceChannels } from "./device-channels.js";
import fastifyWebsocket from "@fastify/websocket";
import { DeviceDesktop, DeviceTargets } from "@hitchlet/device-remote";
import { NativeDesktopTransport } from "./remote/device-desktop.js";
import { deviceSessionPorts } from "./sqlite/device-session.js";
import { DockerVncTools } from "./providers/runtime/runtime-tool-packs.js";
import { RemoteTargets } from "../workflows/manage-remote/targets.js";
import { registerRemoteRoutes } from "./remote/routes.js";
import { ArtifactSources, NativeOciRegistry } from "@hitchlet/images";
import { SQLiteArtifactSourceStore } from "@hitchlet/sqlite/images";
import { registerArtifactSourceRoutes } from "../entrypoints/http/artifact-source-routes.js";
import { backgroundFailureLogFields } from "./logging/background-failures.js";
import { DockerSshConnections } from "./providers/runtime/docker-connections.js";
import { EngineDeployment, PublicCloudAccounts } from "@hitchlet/inventory";
import {
  SQLiteEngineDeploymentStore,
  SQLiteEngineEnvironmentStore,
  SQLiteEngineRetirementStore,
  SQLiteVmEngineSetupStore,
  SQLiteHostEnrollmentStore,
  SQLitePublicCloudAccountStore,
} from "@hitchlet/sqlite/inventory";
import { EngineEnvironments } from "../workflows/manage-infrastructure/engine-environments.js";
import { registerEngineEnvironmentRoutes } from "../workflows/manage-infrastructure/http/engine-environment-routes.js";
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
import { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import { registerPublicCloudRoutes } from "../entrypoints/http/public-cloud-routes.js";
import { DeviceDockerChannels } from "./providers/runtime/device-docker-channels.js";
import { probeDirectDocker } from "@hitchlet/provider-docker";
import {
  DockerEngineInstallConflict,
  UnsupportedEnginePlatform,
  type EngineDeploymentTarget,
} from "@hitchlet/contracts/admin";
import { registerDeviceChannelRoutes } from "../entrypoints/http/device-channel-routes.js";
import { registerHostEnrollmentRoutes } from "../entrypoints/http/host-enrollment-routes.js";
import { HostRetirementService } from "../workflows/manage-platform/host-retirement.js";
import { SQLiteHostRetirementStore } from "@hitchlet/sqlite/inventory";
import { TicketWriteConflict } from "@hitchlet/tickets/termination";
import { HyperVUbuntuService } from "../workflows/manage-infrastructure/hyperv-ubuntu.js";
import {
  SQLiteHyperVUbuntuStore,
  SQLiteProviderConnectionStore,
} from "@hitchlet/sqlite/execution";
import { registerHyperVUbuntuRoutes } from "../workflows/manage-infrastructure/http/hyperv-ubuntu-routes.js";
import {
  AcquireClosedError,
  AcquireRejectedError,
  AdmissionLimitError,
} from "@hitchlet/contracts/application-errors";
import type { AcquireClosedFacts } from "@hitchlet/contracts";
import type {
  AttachToolPackAtRuntime,
  DetachToolPackAtRuntime,
  ResolveToolPackAtRuntime,
} from "@hitchlet/tooling";
import { createToolPackActivations } from "./access/tool-packs.js";
import { registerToolPackRoutes } from "../entrypoints/http/tool-pack-routes.js";
import { registerLeaseMemoryRoutes } from "../entrypoints/http/lease-memory-routes.js";
import { LeaseMemory } from "./lease-memory.js";
import {
  SQLiteLeaseMemory,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import { registerSystemProfileRoutes } from "../entrypoints/http/system-profile-routes.js";
import { SystemProfileMonitor } from "../workflows/manage-environment/system-profile-monitor.js";
import { registerLeaseMonitoringRoutes } from "../entrypoints/http/lease-monitoring-routes.js";
import { LeaseMonitoringService } from "../workflows/manage-environment/lease-monitoring.js";
import {
  SQLiteLeaseMonitoring,
  SQLiteSystemProfiles,
} from "@hitchlet/sqlite/lease-monitoring";
import { DockerLeaseProfile } from "./providers/runtime/docker-profile.js";
import { FoundationEventStream } from "../entrypoints/http/foundation-event-stream.js";
import { configuredExecutionModes } from "./providers/execution-registry.js";
import { MiioNetwork } from "./miio-network.js";
import { SmartPlugs } from "./smart-plugs.js";
import { DevicePower } from "./device-power.js";
import { MaintenanceHoldService } from "@hitchlet/maintenance";
import { SQLiteMaintenanceHoldStore } from "@hitchlet/sqlite/maintenance";
import { roleScopes } from "@hitchlet/access";
import {
  MaintenanceService,
  admissionOpen,
} from "../workflows/maintain-controller/maintenance.js";
import { approveRecovery } from "../workflows/maintain-controller/controller-recovery.js";
import {
  DiagnosticsSchema,
  CredentialListSchema,
  CredentialQuerySchema,
  SystemHealthSchema,
  AdmissionPauseSchema,
  BackupViewSchema,
  BackupListSchema,
  BackupCreateSchema,
  CredentialRotationSchema,
  CredentialReceiptSchema,
  RecoveryApprovalSchema,
} from "@hitchlet/contracts/admin";
import { SQLiteEnergyStore } from "@hitchlet/sqlite/maintenance";
import { registerPowerRoutes } from "../entrypoints/http/power-routes.js";
import { HealthResponseSchema } from "@hitchlet/contracts/health";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import { redact } from "./config.js";
import { randomUUID } from "node:crypto";
import {
  AccessCommandRequestSchema,
  EventQuerySchema,
  PageQuerySchema,
  ImageSummaryPageSchema,
  AuthenticatedPrincipalSchema,
} from "@hitchlet/contracts";
import type { Storage } from "@hitchlet/sqlite";
import { createTicketService } from "./sqlite/tickets.js";
import {
  isExistingTicketRoute,
  registerTicketRoutes,
} from "../entrypoints/http/tickets/ticket-routes.js";
import { type TicketLifecycleEvents } from "@hitchlet/tickets";
import { SQLiteTicketProofStore } from "@hitchlet/sqlite/tickets";
import {
  TicketCleanupProofReader,
  TicketReadyInventoryReader,
} from "@hitchlet/tickets/fulfillment";
import { resourceManifest } from "@hitchlet/environments";
import { EnvironmentQueries } from "@hitchlet/environments";
import { SQLiteEnvironmentReadStore } from "@hitchlet/sqlite/environments";
import { registerEnvironmentRoutes } from "../entrypoints/http/environment-routes.js";
import { ImageQueries } from "@hitchlet/images";
import { SQLiteImageReadStore } from "@hitchlet/sqlite/images";
import { ResourceEventHistory } from "@hitchlet/audit";
import { SQLiteResourceEventSource } from "@hitchlet/sqlite/resource-events";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import {
  apiError,
  normalizeLimitQuery,
  parseInput,
  uuidParam,
} from "../entrypoints/http/requests.js";
import {
  Authenticator,
  AuthFailure,
  type Principal,
} from "../entrypoints/http/http-authenticator.js";
import { openApiDocument } from "../entrypoints/http/openapi.js";
import {
  ConsoleService,
  type ConsoleCredentialService,
  type ConsoleExecutor,
} from "@hitchlet/access";
import { LeaseTiming } from "@hitchlet/leases";
import {
  ConsoleCredentialRequestSchema,
  ConsoleCommandSchema,
} from "@hitchlet/contracts";
import { AccessService } from "./access/ssh-access.js";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { AdminService } from "../workflows/manage-platform/inventory-admin.js";
import { createManagementService } from "./management.js";
import { AdminCommandJournal } from "./admin-command-journal.js";
import { registerManagementRoutes } from "../entrypoints/management-http/management-routes.js";
import {
  managementRequestContract,
  ProfileRevisionViewSchema,
  ProfileGrantRevokeRequestSchema,
  RevocationImpactSchema,
  ProfileGrantRevocationSchema,
  ImageAliasNameSchema,
  ImagePublishRequestSchema,
  ImagePublishReceiptSchema,
  ImageAliasRequestSchema,
  ImageAliasReceiptSchema,
  ProviderConnectionInputSchema,
  MachineInputSchema,
  MachineDisplayNameUpdateSchema,
  MachineDisplayNameReceiptSchema,
  MachineUsageModeUpdateSchema,
  MachineUsageModeReceiptSchema,
  NodeInputSchema,
  NodeRuntimeConfigSchema,
  TartNodeRuntimeConfigSchema,
  HyperVNodeRuntimeConfigSchema,
  NodeCapabilityAttestationSchema,
  NodeCapabilityAttestationReceiptSchema,
  NetworkProfileInputSchema,
  NetworkProfileRevisionSchema,
  StorageProfileInputSchema,
  StorageProfileRevisionSchema,
  ImageDraftSchema,
  ImageVersionDraftSchema,
  DraftArtifactSchema,
  ImageValidationRequestSchema,
  CacheArtifactSchema,
  ProviderConnectionViewSchema,
  NodeViewSchema,
  AdminInstallationViewSchema,
  ControllerAddressInputSchema,
  ControllerAddressSettingsSchema,
  AdminProfileViewSchema,
  AdminValidationViewSchema,
  AdminImageVersionSummarySchema,
  AdminValidationHistoryItemSchema,
  AdminImageAliasViewSchema,
  AdminCacheOperationReceiptSchema,
  ProviderOperationReceiptSchema,
  MachineReceiptSchema,
  NodeReceiptSchema,
  ProfileWriteReceiptSchema,
  DraftCreationReceiptSchema,
  DraftVersionViewSchema,
  ArtifactReceiptSchema,
  ValidationScheduleReceiptSchema,
  CachePlanReceiptSchema,
  MachineDependencyViewSchema,
  MachineBudgetUpdateSchema,
  MachineBudgetReceiptSchema,
  MachineDeviceBindingSchema,
  MaintenanceHoldInputSchema,
  MaintenanceHoldReleaseSchema,
  MaintenanceHoldReceiptSchema,
} from "@hitchlet/contracts/admin";
import type { ImageValidationRequest } from "@hitchlet/contracts/internal";
import type { TartFactsForRevision } from "./providers/runtime/runtime-credentials.js";
import { LocalSecretStore } from "./local-secret-store.js";
import { SQLiteIdentityStore } from "@hitchlet/sqlite/identity";
import { SQLiteInstallationStore, StorageError } from "@hitchlet/sqlite";
import { z } from "zod";

/** Optional protocol wiring used by isolated application regression fixtures. */
export interface TicketProtocolFixture {
  /**
   * Checks whether a registered fixture path allows existing owner access.
   * @param method - HTTP request method.
   * @param route - Router's canonical route template.
   * @returns Whether the fixture accepts owner access on the path.
   */
  isExistingRoute(method: string, route: string | undefined): boolean;
  /**
   * Attaches the regression transport to the in-process application.
   * @param app - Isolated controller.
   * @param identify - Current request authenticator.
   */
  register(
    app: FastifyInstance,
    identify: (request: FastifyRequest, write?: boolean) => Promise<Principal>,
  ): void;
}

export interface AppRuntime {
  /** Runtime callback for verified in-place tool attachment. */
  readonly mountToolPack?: AttachToolPackAtRuntime;
  readonly unmountToolPack?: DetachToolPackAtRuntime;
  readonly resolveToolPack?: ResolveToolPackAtRuntime;
  readonly console?: ConsoleExecutor;
  readonly consoleCredentials?: ConsoleCredentialService;
  readonly storage?: Storage;
  readonly maintenance?: MaintenanceService;
  readonly logStream?: NodeJS.WritableStream;
  readonly recoveryState?: () => "ready" | "recovering" | "unavailable";
  readonly secrets?: LocalSecretStore;
  /** Native engine deployment supplied at the Controller composition boundary. */
  readonly deviceChannels?: DeviceChannels;
  readonly deviceVmRuntime?: DeviceVmRuntime;
  readonly dockerEngineDeployment?: import("@hitchlet/contracts/admin").IDockerEngineDeploymentProvider;
  /** Shares durable lifecycle wake signals with the controller workers. */
  readonly ticketEvents?: TicketLifecycleEvents;
  /** Explicit transport fixture supplied by an in-process regression test. */
  readonly ticketProtocolFixture?: TicketProtocolFixture;
  readonly tartFactsForRevision?: TartFactsForRevision;
  readonly hyperVFactsForRevision?: import("./providers/runtime/runtime-credentials.js").HyperVFactsForRevision;
}
type Row = Record<string, string | number | bigint | null>;
export async function buildApp(
  config: Config,
  runtime: AppRuntime = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    genReqId: () => randomUUID(),
    logger: {
      level: config.LOG_LEVEL,
      ...(runtime.logStream ? { stream: runtime.logStream } : {}),
      redact: {
        paths: ["req.headers.*"],
        censor: "[REDACTED]",
      },
    },
  });
  // Install the shared API envelope before registering routes or awaiting any
  // plugin compilation, so static-enabled and API-only apps behave identically.
  app.setErrorHandler((error, request, reply) => {
    const errorCode =
      error instanceof Error && "code" in error ? error.code : undefined;
    const applicationStatus =
      error instanceof ApplicationError
        ? error.code === "forbidden"
          ? 403
          : error.code === "not_found"
            ? 404
            : error.code === "invalid_request" ||
                error.code === "environment_unsupported"
              ? 422
              : error.code === "queue_limit_exceeded"
                ? 429
                : error.code === "agent_epoch_conflict" ||
                    error.code === "generation_conflict" ||
                    error.code === "lease_version_conflict" ||
                    error.code === "ticket_version_conflict"
                  ? 412
                  : 409
        : undefined;
    const inputParserStatus =
      errorCode === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      errorCode === "FST_ERR_CTP_EMPTY_JSON_BODY"
        ? 400
        : errorCode === "FST_ERR_CTP_BODY_TOO_LARGE"
          ? 413
          : errorCode === "FST_ERR_CTP_INVALID_MEDIA_TYPE"
            ? 415
            : undefined;
    const status =
      applicationStatus ??
      inputParserStatus ??
      (error instanceof AuthFailure
        ? error.code === "unauthenticated"
          ? 401
          : 403
        : error instanceof RangeError
          ? 422
          : errorCode === "STORAGE_MAINTENANCE" ||
              errorCode === "STORAGE_FULL" ||
              errorCode === "STORAGE_IO" ||
              errorCode === "STORAGE_READ_ONLY" ||
              errorCode === "STORAGE_BUSY"
            ? 503
            : error instanceof TicketWriteConflict ||
                errorCode === "STORAGE_CAS_FAILED"
              ? 412
              : errorCode === "STORAGE_CONSTRAINT"
                ? 409
                : 500);
    const code =
      error instanceof ApplicationError
        ? error.code
        : error instanceof AuthFailure
          ? error.code
          : status === 400 || status === 413 || status === 415 || status === 422
            ? "invalid_request"
            : status === 503
              ? errorCode === "STORAGE_MAINTENANCE"
                ? "admission_paused"
                : "storage_unavailable"
              : status === 412
                ? "version_conflict"
                : status === 409
                  ? "conflict"
                  : "internal_error";
    request.log.warn(
      {
        requestId: request.id,
        errorName: error instanceof Error ? error.name : "UnknownError",
        storageCode: error instanceof StorageError ? error.code : undefined,
      },
      "request failed",
    );
    const envelope = apiError(request.id, code, status === 503);
    if (error instanceof AcquireClosedError) {
      return reply.code(409).send({
        error: {
          ...envelope.error,
          operationOutcome: error.operationOutcome,
          details: closedAcquireDetails(error.closed),
        },
      });
    }
    if (
      error instanceof AdmissionLimitError ||
      error instanceof AcquireRejectedError
    ) {
      const limit =
        error instanceof AdmissionLimitError
          ? error.limit
          : error.admissionLimit;
      return reply.code(status).send({
        error: {
          ...envelope.error,
          ...(limit ? { message: error.message, details: limit } : {}),
          ...(error instanceof AcquireRejectedError
            ? { operationOutcome: error.operationOutcome }
            : {}),
        },
      });
    }
    return reply.code(status).send(envelope);
  });
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 1024 * 1024, perMessageDeflate: false },
  });

  app.get("/healthz", async () =>
    HealthResponseSchema.parse({
      status: "ok",
      stage: "D05",
      executionMode: config.EXECUTION_MODE,
      recoveryState: runtime.recoveryState?.() ?? "ready",
    }),
  );
  app.get("/v1/openapi.json", async () => openApiDocument());

  if (runtime.storage) {
    const maintenance =
      runtime.maintenance ??
      new MaintenanceService(
        runtime.storage,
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
    const auth = new Authenticator(runtime.storage);
    const identities = new SQLiteIdentityStore(runtime.storage);
    const environmentQueries = new EnvironmentQueries(
      new SQLiteEnvironmentReadStore(runtime.storage),
    );
    const imageQueries = new ImageQueries(
      new SQLiteImageReadStore(runtime.storage),
    );
    const eventReader = new ResourceEventHistory(
      new SQLiteResourceEventSource(runtime.storage),
    );
    const leaseAccess = new SQLiteLeaseAccessReadStore(runtime.storage);
    const consoleService = runtime.console
      ? new ConsoleService(leaseAccess, runtime.console, new LeaseTiming())
      : undefined;
    const access = new AccessService(
      runtime.storage,
      leaseAccess,
      Date.now,
      runtime.secrets,
    );
    const toolRegistry = config.HITCHLET_TOOL_PACKS_JSON ?? {};
    const tools =
      runtime.mountToolPack &&
      (runtime.resolveToolPack || Object.keys(toolRegistry).length > 0)
        ? createToolPackActivations(
            runtime.storage,
            leaseAccess,
            toolRegistry,
            runtime.mountToolPack,
            runtime.resolveToolPack,
            runtime.unmountToolPack,
          )
        : undefined;
    const enrollmentSsh = new HostEnrollmentSshConnection();
    const deviceChannels = runtime.deviceChannels ?? new DeviceChannels();
    const deviceVmRuntime =
      runtime.deviceVmRuntime ??
      new DeviceVmRuntime(runtime.storage, deviceChannels);
    const deviceDockerChannels = new DeviceDockerChannels(deviceChannels);
    const directDocker = runtime.secrets
      ? new DockerSshConnections(
          runtime.storage,
          runtime.secrets,
          enrollmentSsh,
          deviceDockerChannels,
        )
      : undefined;
    const admin = new AdminService(
      runtime.storage,
      Date.now,
      runtime.secrets
        ? (versionRef) => runtime.secrets!.get(versionRef)
        : undefined,
      runtime.tartFactsForRevision,
      configuredExecutionModes(config.EXECUTION_MODE),
      runtime.hyperVFactsForRevision,
      directDocker ? (revisionId) => directDocker.probe(revisionId) : undefined,
    );
    const maintenanceHolds = new MaintenanceHoldService(
      new SQLiteMaintenanceHoldStore(runtime.storage),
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
      new SQLiteArtifactSourceStore(runtime.storage),
      new NativeOciRegistry(),
      runtime.secrets,
      config.HITCHLET_OCI_CACHE_ORIGIN ?? null,
    );
    registerArtifactSourceRoutes(app, artifactSources, requireAdmin);
    const systemProfileStore = new SQLiteSystemProfiles(runtime.storage);
    if (runtime.secrets) {
      const systemProfiles = new SystemProfileMonitor(
        systemProfileStore,
        artifactSources,
        runtime.secrets,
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
        new SQLitePublicCloudAccountStore(runtime.storage),
        runtime.secrets,
        {},
      ),
      requireAdmin,
    );
    const enrollmentStore = new SQLiteHostEnrollmentStore(runtime.storage);
    const enrollmentOrigin = config.HITCHLET_ENROLLMENT_ORIGIN;
    const addressStore = new SQLiteInstallationStore(runtime.storage);
    const controllerOrigin = async () =>
      (await addressStore.controllerOrigin()) ?? enrollmentOrigin;
    const installationId = async () => {
      const row = await runtime.storage?.get<{ installation_id: string }>(
        "SELECT installation_id FROM installations WHERE singleton=1",
      );
      if (!row) throw new Error("Controller installation not initialized");
      return row.installation_id;
    };
    const retirementStore = new SQLiteHostRetirementStore(runtime.storage);
    const retirement = runtime.secrets
      ? new HostRetirementService(
          retirementStore,
          enrollmentStore,
          runtime.secrets,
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
    const deviceConnections = new SQLiteProviderConnectionStore(
      runtime.storage,
    );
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
      new SQLiteEngineDeploymentStore(runtime.storage),
      runtime.dockerEngineDeployment ?? {
        async supports(target) {
          if (!("deviceIdentity" in target) || !config.HITCHLET_DEVICE_BIN_DIR)
            return false;
          if (target.os === "linux")
            return /^Ubuntu(?:\s|$)/.test(target.osVersion);
          return Boolean(await desktopAssets?.release(target));
        },
        async ensure(target, operationId) {
          if (!("deviceIdentity" in target))
            throw new UnsupportedEnginePlatform();
          if (target.os === "linux")
            return deviceDockerChannels.install(
              target.enrollmentId,
              operationId,
            );
          const artifact = await desktopAssets?.release(target);
          if (!artifact)
            throw new DockerEngineInstallConflict(
              "docker_desktop_artifact_unavailable",
            );
          return deviceDockerChannels.installDesktop(
            target.enrollmentId,
            operationId,
            artifact,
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
      new SQLiteVmEngineSetupStore(runtime.storage),
      deviceChannels,
      deviceVmRuntime,
      (input) => admin.registerNode(input),
      Date.now,
      vmEngineAssets,
    );
    const engineDirectory = new SQLiteEngineRetirementStore(runtime.storage);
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
      const vmInstallation = vmEngineSetup.installation(vm, snapshot, nodes);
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
          MachineEnginesSchema.parse(
            (await readMachineEngines(machineId)).view,
          ),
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
        (runtime.recoveryState?.() ?? "ready") !== "ready"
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
        const { optionId } = parseInput(
          EngineInstallRequestSchema,
          request.body,
        );
        const { installers } = await readMachineEngines(machineId);
        const choice = installers.find(({ option }) => option?.id === optionId);
        const operationId =
          choice?.option?.status === "available"
            ? (await choice.start(actor.consumerId)).id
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
    const managementJournal = new AdminCommandJournal(runtime.storage);
    const ticketOperations = createTicketService({
      storage: runtime.storage,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      ...(runtime.ticketEvents ? { events: runtime.ticketEvents } : {}),
    });
    const managementAuthorization = createManagementService(runtime.storage, {
      preview: ticketOperations.catalogPreview,
      queries: ticketOperations.queries,
    });
    const journalRequests = new Map<
      string,
      { consumerId: string; key: string; path: string }
    >();
    // Contracts own the recoverable-write allowlist; server keeps only current authorization dispatch.
    const journalOperatorRoutes = new Set([
      "POST /v1/nodes/:nodeId/image-cache/prewarm",
      "POST /v1/nodes/:nodeId/image-cache/gc",
      "POST /v1/admin/operations/:operationId/retry",
      "PUT /v1/nodes/:id/admission",
      "PUT /v1/machines/:id/admission",
    ]);
    const collaboratorHoldRoutes = new Set([
      "PUT /v1/machines/:machineId/maintenance-holds/:holdId",
      "POST /v1/machines/:machineId/maintenance-holds/:holdId/release",
    ]);
    app.addHook("preHandler", async (request, reply) => {
      const template = `${request.method} ${request.routeOptions.url}`;
      const path = request.url.split("?")[0]!;
      if (
        !managementRequestContract(request.method, path) ||
        template === "POST /v1/tickets/:ticketId/revoke"
      )
        return; // Ticket revoke has its own atomic idempotency boundary.
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string") return; // Existing HTTP clients may omit it; SDK management writes always provide it.
      const actor =
        journalOperatorRoutes.has(template) ||
        collaboratorHoldRoutes.has(template)
          ? await identify(request, true)
          : await requireAdmin(request, true);
      if (collaboratorHoldRoutes.has(template)) {
        if (
          !["admin", "operator", "consumer"].includes(actor.role) ||
          !actor.scopes.includes("tickets:write")
        )
          throw new AuthFailure("forbidden");
        const machineId = uuidParam(request.params, "machineId"),
          holdId = uuidParam(request.params, "holdId"),
          holdActor = { consumerId: actor.consumerId, scopes: actor.scopes };
        if (request.method === "PUT")
          await maintenanceHolds.authorizeAcquire({
            machineId,
            holdId,
            body: parseInput(MaintenanceHoldInputSchema, request.body),
            actor: holdActor,
          });
        else
          await maintenanceHolds.authorizeRelease({
            machineId,
            holdId,
            actor: holdActor,
          });
      }
      if (journalOperatorRoutes.has(template)) {
        if (
          !["admin", "operator"].includes(actor.role) ||
          !actor.scopes.includes("tickets:revoke")
        )
          throw new AuthFailure("forbidden");
        if (template.includes(":operationId")) {
          await managementAuthorization.operationById(
            actor,
            uuidParam(request.params, "operationId"),
          );
        } else if (template.includes("/image-cache/"))
          await managementAuthorization.authorizeCache(
            actor,
            uuidParam(request.params, "nodeId"),
            parseInput(CacheArtifactSchema, request.body).artifactId,
          );
        else
          await managementAuthorization.authorizeAdmission(
            actor,
            template.includes("/nodes/") ? "nodes" : "machines",
            uuidParam(request.params, "id"),
          );
      }
      const commandPath = `${request.method} ${request.url.split("?")[0]!}`;
      const prepared = await managementJournal.prepare(
        actor.consumerId,
        key,
        commandPath,
        { body: request.body, ifMatch: request.headers["if-match"] ?? null },
      );
      if (!prepared.fresh)
        return reply
          .code(prepared.status)
          .header("Cache-Control", "no-store")
          .send(prepared.body);
      journalRequests.set(request.id, {
        consumerId: actor.consumerId,
        key,
        path: commandPath,
      });
    });
    app.addHook("onSend", async (request, reply, payload) => {
      const command = journalRequests.get(request.id);
      if (!command) return payload;
      journalRequests.delete(request.id);
      if (typeof payload === "string")
        await managementJournal.complete(
          command.consumerId,
          command.key,
          command.path,
          reply.statusCode,
          JSON.parse(payload) as unknown,
        );
      return payload;
    });
    registerManagementRoutes(
      app,
      managementAuthorization,
      managementJournal,
      (r, write) => identify(r, write),
      requireAdmin,
    );
    app.get("/v1/system/diagnostics", async (request, reply) => {
      await requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return DiagnosticsSchema.parse(await maintenance.diagnostics());
    });
    app.get("/v1/system/health", async (request, reply) => {
      await requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return SystemHealthSchema.parse(await maintenance.health());
    });
    app.get("/v1/system/backups", async (request, reply) => {
      await requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return BackupListSchema.parse(await maintenance.backups());
    });
    app.post("/v1/system/backups", async (request, reply) => {
      const actor = await requireAdmin(request, true);
      parseInput(BackupCreateSchema, request.body);
      const key = request.headers["idempotency-key"];
      if (typeof key !== "string" || !key || key.length > 200)
        throw new RangeError("Idempotency-Key required");
      reply.header("Cache-Control", "no-store");
      return BackupViewSchema.parse(
        await maintenance.backup(key, actor.consumerId, request.id),
      );
    });
    app.post("/v1/system/admission/pause", async (request, reply) => {
      const actor = await requireAdmin(request, true);
      reply.header("Cache-Control", "no-store");
      return SystemHealthSchema.parse(
        await maintenance.pause(
          parseInput(AdmissionPauseSchema, request.body).reason,
          actor.consumerId,
          request.id,
        ),
      );
    });
    app.post("/v1/system/admission/resume", async (request, reply) => {
      const actor = await requireAdmin(request, true);
      reply.header("Cache-Control", "no-store");
      return SystemHealthSchema.parse(
        await maintenance.resume(
          parseInput(AdmissionPauseSchema, request.body).reason,
          actor.consumerId,
          request.id,
        ),
      );
    });
    app.post("/v1/system/recovery/approve", async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const body = parseInput(RecoveryApprovalSchema, request.body);
      await approveRecovery(
        runtime.storage!,
        actor.consumerId,
        request.id,
        body.reason,
      );
      reply.header("Cache-Control", "no-store");
      return SystemHealthSchema.parse(await maintenance.health());
    });
    app.get("/v1/system/credentials", async (request, reply) => {
      await requireAdmin(request);
      const query = parseInput(CredentialQuerySchema, request.query);
      reply.header("Cache-Control", "no-store");
      return CredentialListSchema.parse(
        await identities.credentials(query.consumerId),
      );
    });
    app.post("/v1/system/credentials/rotate", async (request, reply) => {
      const actor = await requireAdmin(request, true);
      const body = parseInput(CredentialRotationSchema, request.body);
      reply.header("Cache-Control", "no-store");
      return CredentialReceiptSchema.parse(
        await identities.rotateCredential(
          body.consumerId,
          body.credentialId,
          actor.consumerId,
          request.id,
        ),
      );
    });
    if (config.HITCHLET_DEVICE_BIN_DIR)
      registerDeviceChannelRoutes(app, {
        deviceInventory: enrollmentStore.deviceInventory.bind(enrollmentStore),
        session: deviceSessionPorts(enrollmentStore, systemProfileStore),
        binaryDirectory: config.HITCHLET_DEVICE_BIN_DIR,
        ...(vmEngineAssets ? { vmEngineAssets } : {}),
        ...(desktopAssets ? { desktopAssets } : {}),
        deviceChannels,
        engines: engineDeployments,
        requireAdmin,
      });
    const energyStore = new SQLiteEnergyStore(runtime.storage);
    const plugs = new SmartPlugs(
      energyStore.plugs,
      [new MiioNetwork(energyStore.plugs, deviceChannels, Date.now)],
      runtime.secrets,
      Date.now,
    );
    const power = new DevicePower(energyStore, deviceChannels, plugs);
    const allocationTargets = new SQLiteAllocationPower(runtime.storage);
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
    app.put(
      "/v1/machines/:machineId/device-binding",
      async (request, reply) => {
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
      },
    );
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
        return reply
          .code(200)
          .send(ProviderOperationReceiptSchema.parse(result));
      },
    );
    app.get<{ Params: { operationId: string } }>(
      "/v1/provider-discovery/:operationId",
      async (request, reply) => {
        await requireAdmin(request);
        const receipt = await admin.discoveryReceipt(
          request.params.operationId,
        );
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
    app.put(
      "/v1/nodes/:nodeId/hyperv-runtime-config",
      async (request, reply) => {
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
      },
    );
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
        return reply
          .code(200)
          .header("ETag", `"${result.version}"`)
          .send(result);
      },
    );
    app.get("/v1/nodes", async (request) => {
      await requireAdmin(request);
      return NodeViewSchema.array().parse(await admin.listNodes());
    });
    app.post("/v1/network-profiles", async (request, reply) => {
      await requireAdmin(request, true);
      const body = parseInput(NetworkProfileInputSchema, request.body);
      return reply.code(201).send(
        ProfileWriteReceiptSchema.parse(
          await admin.createProfile("network", {
            name: body.name,
            config: body.policy,
            authorizedConsumerIds: body.authorizedConsumerIds,
          }),
        ),
      );
    });
    app.post("/v1/storage-profiles", async (request, reply) => {
      await requireAdmin(request, true);
      const body = parseInput(StorageProfileInputSchema, request.body);
      return reply.code(201).send(
        ProfileWriteReceiptSchema.parse(
          await admin.createProfile("storage", {
            name: body.name,
            protocol: body.protocol,
            config: body.config,
            secretVersionRef: body.secretVersionRef,
            authorizedConsumerIds: body.authorizedConsumerIds,
          }),
        ),
      );
    });
    app.post<{ Params: { profileId: string } }>(
      "/v1/network-profiles/:profileId/revisions",
      async (request, reply) => {
        await requireAdmin(request, true);
        const expected = ifMatchVersion(request.headers["if-match"]);
        const body = parseInput(NetworkProfileRevisionSchema, request.body);
        return reply
          .code(201)
          .send(
            ProfileWriteReceiptSchema.parse(
              await admin.newProfileRevision(
                "network",
                request.params.profileId,
                expected,
                { config: body.policy },
              ),
            ),
          );
      },
    );
    app.post<{ Params: { profileId: string } }>(
      "/v1/storage-profiles/:profileId/revisions",
      async (request, reply) => {
        await requireAdmin(request, true);
        const expected = ifMatchVersion(request.headers["if-match"]);
        const body = parseInput(StorageProfileRevisionSchema, request.body);
        return reply
          .code(201)
          .send(
            ProfileWriteReceiptSchema.parse(
              await admin.newProfileRevision(
                "storage",
                request.params.profileId,
                expected,
                body,
              ),
            ),
          );
      },
    );
    app.get("/v1/network-profiles", async (request) => {
      await requireAdmin(request);
      return AdminProfileViewSchema.array().parse(
        await admin.listProfiles("network"),
      );
    });
    app.get("/v1/storage-profiles", async (request) => {
      await requireAdmin(request);
      return AdminProfileViewSchema.array().parse(
        await admin.listProfiles("storage"),
      );
    });
    for (const kind of ["network", "storage"] as const) {
      app.get(`/v1/${kind}-profiles/:profileId/revisions`, async (request) => {
        await requireAdmin(request);
        return ProfileRevisionViewSchema.array().parse(
          await admin.profileRevisions(
            kind,
            uuidParam(request.params, "profileId"),
          ),
        );
      });
    }
    app.post("/v1/admin/profile-grants/revoke/preview", async (request) => {
      await requireAdmin(request, true);
      return RevocationImpactSchema.parse(
        await admin.previewGrantRevocation(
          parseInput(ProfileGrantRevokeRequestSchema, request.body),
        ),
      );
    });
    app.post("/v1/admin/profile-grants/revoke", async (request) => {
      const actor = await requireAdmin(request, true);
      const journal = journalRequests.get(request.id);
      if (!journal)
        throw new RangeError(
          "Idempotency-Key is required for grant revocation",
        );
      return ProfileGrantRevocationSchema.parse(
        await admin.revokeGrants(
          parseInput(ProfileGrantRevokeRequestSchema, request.body),
          actor.consumerId,
          request.id,
          journal,
        ),
      );
    });
    app.post("/v1/images", async (request, reply) => {
      await requireAdmin(request, true);
      const body = parseInput(ImageDraftSchema, request.body);
      const { description, ...draft } = body;
      return reply.code(201).send(
        DraftCreationReceiptSchema.parse(
          await admin.createDraft({
            ...draft,
            ...(typeof description === "string" ? { description } : {}),
          }),
        ),
      );
    });
    app.post<{ Params: { imageId: string } }>(
      "/v1/images/:imageId/versions",
      async (request, reply) => {
        await requireAdmin(request, true);
        const body = parseInput(ImageVersionDraftSchema, request.body);
        return reply.code(201).send(
          DraftCreationReceiptSchema.parse(
            await admin.createVersion({
              imageId: request.params.imageId,
              ...body,
            }),
          ),
        );
      },
    );
    app.post<{ Params: { versionId: string } }>(
      "/v1/image-versions/:versionId/artifacts",
      async (request, reply) => {
        await requireAdmin(request, true);
        const body = parseInput(DraftArtifactSchema, request.body);
        return reply
          .code(201)
          .send(
            ArtifactReceiptSchema.parse(
              await admin.addDraftArtifact(request.params.versionId, body),
            ),
          );
      },
    );
    app.post<{ Params: { versionId: string } }>(
      "/v1/image-versions/:versionId/publish",
      async (request) => {
        await requireAdmin(request, true);
        const body = parseInput(ImagePublishRequestSchema, request.body);
        return ImagePublishReceiptSchema.parse(
          await admin.publishVersion(
            request.params.versionId,
            body.expectedEntityVersion,
          ),
        );
      },
    );
    app.put<{ Params: { imageId: string; alias: string } }>(
      "/v1/images/:imageId/aliases/:alias",
      async (request) => {
        await requireAdmin(request, true);
        const body = parseInput(ImageAliasRequestSchema, request.body);
        const alias = parseInput(ImageAliasNameSchema, request.params.alias);
        return ImageAliasReceiptSchema.parse(
          await admin.moveImageAlias(
            request.params.imageId,
            alias,
            body.versionId,
            body.expectedVersion,
          ),
        );
      },
    );
    app.post<{ Params: { validationId: string } }>(
      "/v1/image-validations/:validationId/cancel",
      async (request) => {
        await requireAdmin(request, true);
        if (!(await admin.getValidation(request.params.validationId)))
          throw new ApplicationError("not_found");
        await admin.cancelValidation(request.params.validationId);
        return AdminValidationViewSchema.parse(
          await admin.getValidation(request.params.validationId),
        );
      },
    );
    app.get<{ Params: { validationId: string } }>(
      "/v1/image-validations/:validationId",
      async (request) => {
        await requireAdmin(request);
        const row = await admin.getValidation(request.params.validationId);
        if (!row) throw new ApplicationError("not_found");
        return AdminValidationViewSchema.parse(row);
      },
    );
    app.post<{ Params: { versionId: string } }>(
      "/v1/image-versions/:versionId/validate",
      async (request, reply) => {
        const actor = await requireAdmin(request, true);
        const body = parseInput(ImageValidationRequestSchema, request.body);
        return reply.code(202).send(
          ValidationScheduleReceiptSchema.parse(
            await admin.scheduleValidation({
              ...(body as ImageValidationRequest),
              versionId: request.params.versionId,
              requestedBy: actor.consumerId,
            }),
          ),
        );
      },
    );
    app.post<{ Params: { nodeId: string } }>(
      "/v1/nodes/:nodeId/image-cache/prewarm",
      async (request, reply) => {
        const actor = await identify(request, true);
        if (
          !["admin", "operator"].includes(actor.role) ||
          !actor.scopes.includes("tickets:revoke")
        )
          throw new AuthFailure("forbidden");
        await managementAuthorization.authorizeAdmission(
          actor,
          "nodes",
          uuidParam(request.params, "nodeId"),
        );
        const body = parseInput(CacheArtifactSchema, request.body);
        await managementAuthorization.authorizeCache(
          actor,
          uuidParam(request.params, "nodeId"),
          body.artifactId,
        );
        const plan = await admin.prewarmImageCache({
          nodeId: request.params.nodeId,
          artifactId: body.artifactId,
        });
        if (plan.state === "conflict") throw new ApplicationError("conflict");
        return reply.code(202).send(CachePlanReceiptSchema.parse(plan));
      },
    );
    app.post<{ Params: { nodeId: string } }>(
      "/v1/nodes/:nodeId/image-cache/gc",
      async (request, reply) => {
        const actor = await identify(request, true);
        if (
          !["admin", "operator"].includes(actor.role) ||
          !actor.scopes.includes("tickets:revoke")
        )
          throw new AuthFailure("forbidden");
        await managementAuthorization.authorizeAdmission(
          actor,
          "nodes",
          uuidParam(request.params, "nodeId"),
        );
        const body = parseInput(CacheArtifactSchema, request.body);
        await managementAuthorization.authorizeCache(
          actor,
          uuidParam(request.params, "nodeId"),
          body.artifactId,
        );
        const plan = await admin.planCacheEviction({
          nodeId: request.params.nodeId,
          artifactId: body.artifactId,
        });
        if (plan.state === "conflict") throw new ApplicationError("conflict");
        return reply.code(202).send(CachePlanReceiptSchema.parse(plan));
      },
    );
    const eventStreams = new Set<() => void>();
    const loginFailures = new Map<string, { count: number; since: number }>();
    let closing = false;
    const closeEventStreams = () => {
      closing = true;
      for (const close of eventStreams) close();
      eventStreams.clear();
    };
    app.addHook("preClose", closeEventStreams);
    app.addHook("onClose", closeEventStreams);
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
          runtime.ticketProtocolFixture?.isExistingRoute(
            request.method,
            request.routeOptions.url,
          ) === true,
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
      directDocker && runtime.secrets
        ? new LeaseRemoteServices(
            new SQLiteLeaseRemoteStore(runtime.storage),
            leaseAccess,
            allocationTargets,
            directDocker,
            runtime.secrets,
            new DockerVncTools(
              runtime.storage,
              runtime.secrets,
              installationId,
            ),
          )
        : undefined;
    registerRemoteRoutes(
      app,
      identify,
      new RemoteTargets(
        deviceTargets,
        ticketOperations.queries,
        leaseAccess,
        !!runtime.secrets,
        leaseRemote,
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
      new SQLiteEngineEnvironmentStore(runtime.storage),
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
      new SQLiteHyperVUbuntuStore(runtime.storage),
      configuredExecutionModes(config.EXECUTION_MODE),
      ticketOperations,
      Date.now,
      directDocker
        ? (allocationId) => directDocker.discoverHyperVGuest(allocationId)
        : undefined,
    );
    registerHyperVUbuntuRoutes(app, hypervUbuntu, requireAdmin);
    const ticketProofStore = new SQLiteTicketProofStore(runtime.storage);
    registerTicketRoutes(app, {
      applications: ticketOperations,
      delegations: ticketOperations.delegations,
      endings: ticketOperations,
      queries: ticketOperations.queries,
      ...(runtime.ticketProtocolFixture ? { fixturePresentation: true } : {}),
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
      ...(runtime.recoveryState
        ? { recoveryState: runtime.recoveryState }
        : {}),
    });
    runtime.ticketProtocolFixture?.register(app, identify);
    app.post("/v1/auth/session", async (request, reply) => {
      const ip = request.ip;
      const now = Date.now();
      const failures = loginFailures.get(ip);
      if (failures && now - failures.since < 10 * 60_000 && failures.count >= 5)
        return reply
          .code(429)
          .header("Retry-After", "600")
          .send(apiError(request.id, "login_rate_limited", true));
      let actor;
      try {
        actor = await auth.bearerPrincipal(request, true);
      } catch (error) {
        const active =
          failures && now - failures.since < 10 * 60_000
            ? failures
            : { count: 0, since: now };
        active.count++;
        loginFailures.set(ip, active);
        if (loginFailures.size > 1000) {
          for (const [key, value] of loginFailures)
            if (now - value.since >= 10 * 60_000) loginFailures.delete(key);
          if (loginFailures.size > 1000)
            loginFailures.delete(loginFailures.keys().next().value!);
        }
        throw error;
      }
      loginFailures.delete(ip);
      const expected = roleScopes(actor.role);
      if (
        expected.length !== actor.scopes.length ||
        expected.some((scope) => !actor.scopes.includes(scope))
      )
        throw new AuthFailure("forbidden");
      const session = await auth.createSession(
        actor.consumerId,
        actor.principalId,
      );
      const secure = config.COOKIE_SECURE ? "; Secure" : "";
      const maxAge = 8 * 60 * 60;
      reply.header("Set-Cookie", [
        `hitchlet_session=${encodeURIComponent(session.token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`,
        `hitchlet_csrf=${encodeURIComponent(session.csrfToken)}; Path=/; Max-Age=${maxAge}; SameSite=Strict${secure}`,
      ]);
      reply
        .header("Cache-Control", "no-store")
        .header("X-CSRF-Token", session.csrfToken);
      return reply.code(201).send(
        AuthenticatedPrincipalSchema.parse({
          consumerId: actor.consumerId,
          role: actor.role,
          scopes: actor.scopes,
          source: "session",
        }),
      );
    });
    app.get("/v1/auth/me", async (request, reply) => {
      const actor = await identify(request);
      reply.header("Cache-Control", "no-store");
      return AuthenticatedPrincipalSchema.parse({
        consumerId: actor.consumerId,
        role: actor.role,
        scopes: actor.scopes,
        source: actor.source,
      });
    });
    app.delete("/v1/auth/session", async (request, reply) => {
      const actor = await identify(request, true);
      if (actor.source !== "session") throw new AuthFailure("forbidden");
      await auth.revokeSession(request);
      const secure = config.COOKIE_SECURE ? "; Secure" : "";
      reply.header("Set-Cookie", [
        `hitchlet_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure}`,
        `hitchlet_csrf=; Path=/; Max-Age=0; SameSite=Strict${secure}`,
      ]);
      return reply.code(204).send();
    });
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
        new LeaseMemory(
          new SQLiteLeaseMemory(runtime.storage),
          new SQLiteRuntimeBindings(runtime.storage),
          directDocker,
        ),
        runtime.recoveryState,
      );
    const { storage, secrets } = runtime;
    if (directDocker) {
      const profiler = new DockerLeaseProfile(allocationTargets, directDocker);
      const monitoring = new LeaseMonitoringService(
        new SQLiteLeaseMonitoring(storage),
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
    app.post<{ Params: { ticketId: string } }>(
      "/v1/tickets/:ticketId/access",
      async (request, reply) => {
        const actor = await identify(request, true);
        if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
          return reply.code(403).send(apiError(request.id, "forbidden", false));
        if (
          config.EXECUTION_MODE !== "simulator" &&
          config.EXECUTION_MODE !== "docker" &&
          config.EXECUTION_MODE !== "tart" &&
          config.EXECUTION_MODE !== "hyperv" &&
          config.EXECUTION_MODE !== "registered"
        )
          return reply
            .code(503)
            .send(apiError(request.id, "access_unavailable", true));
        const key = request.headers["idempotency-key"];
        if (typeof key !== "string" || !key || key.length > 200)
          throw new RangeError("Invalid Idempotency-Key");
        const requestBody = parseInput(
          AccessCommandRequestSchema,
          request.body,
        );
        const grant = await access.get(
          actor.consumerId,
          request.params.ticketId,
          key,
          requestBody.generation,
        );
        return reply
          .code(200)
          .header("Cache-Control", "no-store")
          .header("Pragma", "no-cache")
          .send(grant);
      },
    );
    app.post<{ Params: { ticketId: string } }>(
      "/v1/tickets/:ticketId/console",
      async (request, reply) => {
        const actor = await identify(request, true);
        if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
          return reply.code(403).send(apiError(request.id, "forbidden", false));
        if (!consoleService)
          return reply
            .code(503)
            .send(apiError(request.id, "access_unavailable", true));
        const result = await consoleService.command(
          actor.consumerId,
          request.params.ticketId,
          parseInput(ConsoleCommandSchema, request.body),
        );
        return reply
          .header("Cache-Control", "no-store")
          .header("Pragma", "no-cache")
          .send(result);
      },
    );
    app.post<{ Params: { ticketId: string } }>(
      "/v1/tickets/:ticketId/console-credentials",
      async (request, reply) => {
        const actor = await identify(request, true);
        if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
          return reply.code(403).send(apiError(request.id, "forbidden", false));
        if (!runtime.consoleCredentials)
          return reply
            .code(503)
            .send(apiError(request.id, "access_unavailable", true));
        const key = request.headers["idempotency-key"];
        if (typeof key !== "string" || !key || key.length > 200)
          throw new RangeError("Invalid Idempotency-Key");
        const body = parseInput(ConsoleCredentialRequestSchema, request.body);
        const result = await runtime.consoleCredentials.prepare(
          actor.consumerId,
          request.params.ticketId,
          body.generation,
          key,
        );
        return reply
          .header("Cache-Control", "no-store")
          .header("Pragma", "no-cache")
          .send(result);
      },
    );
    app.get<{ Params: { ticketId: string } }>(
      "/v1/tickets/:ticketId/console-credentials",
      async (request, reply) => {
        const actor = await identify(request);
        if (!actor.scopes.includes("tickets:write") || actor.role === "viewer")
          return reply.code(403).send(apiError(request.id, "forbidden", false));
        if (!runtime.consoleCredentials)
          return reply
            .code(503)
            .send(apiError(request.id, "access_unavailable", true));
        const query = parseInput(
          z.object({ generation: z.coerce.number().int().positive() }).strict(),
          request.query,
        );
        const result = await runtime.consoleCredentials.read(
          actor.consumerId,
          request.params.ticketId,
          query.generation,
        );
        return reply
          .header("Cache-Control", "no-store")
          .header("Pragma", "no-cache")
          .send(result);
      },
    );
    app.get("/v1/images", async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("images:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const query = parseInput(
        PageQuerySchema,
        normalizeLimitQuery(request.query),
      );
      const cursor = decodeCursor(query.cursor);
      if (query.cursor && !cursor) throw new RangeError("Invalid page cursor");
      const limit = query.limit ?? 50;
      const rows = await imageQueries.images(
        actor.consumerId,
        cursor?.id ?? null,
        limit + 1,
      );
      const items = rows.slice(0, limit);
      const nextCursor =
        rows.length > limit && items.length
          ? encodeCursor(String(items.at(-1)!.id))
          : null;
      return ImageSummaryPageSchema.parse({ items, nextCursor });
    });
    app.get<{ Params: { versionId: string } }>(
      "/v1/admin/image-versions/:versionId",
      async (request) => {
        await requireAdmin(request);
        const draft = await admin.getDraftVersion(request.params.versionId);
        if (!draft) throw new ApplicationError("not_found");
        return DraftVersionViewSchema.parse(draft);
      },
    );
    app.get("/v1/admin/image-versions", async (request, reply) => {
      await requireAdmin(request);
      reply.header("Cache-Control", "no-store");
      return z
        .array(AdminImageVersionSummarySchema)
        .parse(await admin.listImageVersions());
    });
    app.get<{ Params: { versionId: string } }>(
      "/v1/admin/image-versions/:versionId/validations",
      async (request, reply) => {
        await requireAdmin(request);
        const items = await admin.listValidationHistory(
          request.params.versionId,
        );
        if (!items) throw new ApplicationError("not_found");
        reply.header("Cache-Control", "no-store");
        return z.array(AdminValidationHistoryItemSchema).parse(items);
      },
    );
    app.get<{ Params: { imageId: string } }>(
      "/v1/admin/images/:imageId/aliases",
      async (request, reply) => {
        await requireAdmin(request);
        const items = await admin.listImageAliases(request.params.imageId);
        if (!items) throw new ApplicationError("not_found");
        reply.header("Cache-Control", "no-store");
        return z.array(AdminImageAliasViewSchema).parse(items);
      },
    );
    app.get<{ Params: { nodeId: string; operationId: string } }>(
      "/v1/nodes/:nodeId/image-cache/operations/:operationId",
      async (request, reply) => {
        const actor = await identify(request);
        if (
          !["admin", "operator", "viewer"].includes(actor.role) ||
          !actor.scopes.includes("tickets:read") ||
          !actor.scopes.includes("images:read")
        )
          throw new AuthFailure("forbidden");
        await managementAuthorization.authorizeAdmission(
          actor,
          "nodes",
          uuidParam(request.params, "nodeId"),
        );
        const receipt = await admin.cacheOperationReceipt(
          uuidParam(request.params, "nodeId"),
          uuidParam(request.params, "operationId"),
        );
        if (!receipt) throw new ApplicationError("not_found");
        await managementAuthorization.authorizeCache(
          actor,
          uuidParam(request.params, "nodeId"),
          receipt.artifactId,
        );
        reply.header("Cache-Control", "no-store");
        return AdminCacheOperationReceiptSchema.parse(receipt);
      },
    );
    app.get<{ Params: { versionId: string } }>(
      "/v1/image-versions/:versionId",
      async (request, reply) => {
        const actor = await identify(request);
        if (!actor.scopes.includes("images:read"))
          return reply.code(403).send(apiError(request.id, "forbidden", false));
        const result = await imageQueries.imageVersion(
          actor.consumerId,
          request.params.versionId,
        );
        if (!result)
          return reply.code(404).send(apiError(request.id, "not_found", false));
        return result;
      },
    );
    app.get("/v1/events", async (request, reply) => {
      const actor = await identify(request);
      if (!actor.scopes.includes("events:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const query = parseInput(
        EventQuerySchema,
        normalizeLimitQuery(request.query),
      );
      return eventReader.page(actor.consumerId, query);
    });
    app.get("/v1/events/stream", async (request, reply) => {
      const actor = await identify(request);
      if (closing)
        return reply
          .code(503)
          .header("Connection", "close")
          .send(apiError(request.id, "service_unavailable", true));
      if (!actor.scopes.includes("events:read"))
        return reply.code(403).send(apiError(request.id, "forbidden", false));
      const query = parseInput(
        EventQuerySchema,
        normalizeLimitQuery({
          ...(request.query as Record<string, unknown>),
          after:
            request.headers["last-event-id"] ??
            (request.query as Record<string, unknown>).after,
        }),
      );
      let after: string = query.after ?? "0";
      const stream: FoundationEventStream = new FoundationEventStream(
        reply.raw,
      );
      const close: () => void = stream.dispose.bind(stream);
      eventStreams.add(close);
      request.raw.socket.once("close", close);
      try {
        reply.hijack();
        reply.raw.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        if (!(await stream.write("retry: 2000\n\n"))) return;
        while (stream.isOpen) {
          // Revalidate the original credential/session every poll. In particular,
          // logout and source credential revocation end an already-open stream.
          try {
            const current = await identify(request);
            if (
              current.consumerId !== actor.consumerId ||
              current.principalId !== actor.principalId
            )
              break;
          } catch {
            break;
          }
          const rows = await eventReader.readAfter(actor.consumerId, {
            ...query,
            after,
          });
          let hasEvents = false;
          for (const event of rows) {
            hasEvents = true;
            if (
              !(await stream.write(
                `id: ${event.id}\nevent: ${event.eventType}\ndata: ${JSON.stringify(event)}\n\n`,
              ))
            )
              break;
            after = event.id;
          }
          if (!stream.isOpen) break;
          if (!hasEvents && !(await stream.write(": keepalive\n\n"))) break;
          await stream.wait(hasEvents ? 0 : 1000);
        }
      } finally {
        close();
        eventStreams.delete(close);
        request.raw.socket.off("close", close);
        if (!reply.raw.destroyed) reply.raw.end();
      }
    });
  }
  if (existsSync(config.GUI_DIR)) {
    await app.register(fastifyStatic, {
      root: path.resolve(config.GUI_DIR),
      prefix: "/",
      wildcard: false,
    });
    app.setNotFoundHandler(async (request, reply) => {
      if (
        request.url.startsWith("/v1/") ||
        request.url === "/v1" ||
        request.url.startsWith("/join/") ||
        request.url.startsWith("/healthz")
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      const index = path.join(path.resolve(config.GUI_DIR), "index.html");
      if (existsSync(index))
        return reply.type("text/html").sendFile("index.html");
      return reply.code(404).send({ error: "Not Found" });
    });
  }
  if (!existsSync(config.GUI_DIR))
    app.setNotFoundHandler(async (request, reply) => {
      if (
        request.url.startsWith("/v1/") ||
        request.url === "/v1" ||
        request.url.startsWith("/healthz")
      )
        return reply.code(404).send(apiError(request.id, "not_found", false));
      return reply.code(404).send(apiError(request.id, "not_found", false));
    });
  app.addHook("onRequest", async (request) => {
    request.log.debug(redact({ headers: request.headers }));
  });
  return app;
}

function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id })).toString("base64url");
}
function decodeCursor(value?: string): { id: string } | null {
  if (!value) return null;
  try {
    const item: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    if (
      typeof item === "object" &&
      item !== null &&
      "id" in item &&
      typeof item.id === "string"
    )
      return { id: item.id };
  } catch {
    /* malformed opaque cursors are rejected by the caller */
  }
  return null;
}
function ifMatchVersion(value: string | string[] | undefined): number {
  if (typeof value !== "string")
    throw new RangeError("If-Match entity version is required");
  const match = /^"?(\d+)"?$/.exec(value);
  const version = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(version) || version < 1)
    throw new RangeError("If-Match entity version is invalid");
  return version;
}

/**
 * Projects closed-key facts into the structured details of a late acquire error.
 * @param closed - Durable terminal facts of the original acquisition key.
 * @returns JSON-serializable error details.
 */
function closedAcquireDetails(
  closed: AcquireClosedFacts,
): Record<string, unknown> {
  const cleanup = closed.cleanup;
  return {
    ticketId: closed.ticketId,
    reason: closed.reason,
    closedAt: closed.closedAt,
    ...(cleanup === undefined
      ? {}
      : {
          cleanup: {
            releasedAt: cleanup.releasedAt,
            cleanupStatus: cleanup.cleanupStatus,
            terminalReason: cleanup.terminalReason,
            allocationIds: [...cleanup.allocationIds],
            operationIds: [...cleanup.operationIds],
          },
        }),
  };
}
