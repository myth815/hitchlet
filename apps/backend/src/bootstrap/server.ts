import { DockerSshConnections } from "./providers/runtime/docker-connections.js";
import { SQLiteRuntimeBindings } from "@hitchlet/sqlite/execution";
import {
  recoveryControlsReady,
  replaceRuntimeDiskObservations,
} from "@hitchlet/sqlite/maintenance";
import { SQLiteInstallationStore } from "@hitchlet/sqlite";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import {
  ConsoleCredentialStore,
  SQLiteConsoleCredentialIdempotencyStore,
} from "@hitchlet/sqlite/access";
import { createHyperVExecutionComposition } from "./providers/hyperv/hyperv-runtime-composition.js";
import { hyperVRuntimeFactsForRevision } from "./providers/runtime/runtime-credentials.js";
import { configuredExecutionModes } from "./providers/execution-registry.js";
import {
  MaintenanceService,
  admissionOpen,
} from "../workflows/maintain-controller/maintenance.js";
import {
  runtimeAgentTransport,
  runtimeClient,
  tartRuntimeFactsForRevision,
} from "./providers/runtime/runtime-credentials.js";
import { performRuntimeToolPackAction } from "./providers/runtime/runtime-tool-packs.js";
import { backgroundFailureLogFields } from "./logging/background-failures.js";
import { RotatingLog } from "./logging/rotating-log.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ConsoleCredentialService } from "@hitchlet/access";
import { LeaseTiming } from "@hitchlet/leases";
import {
  createHyperVCredentialExecutor,
  createHyperVConsoleExecutor,
} from "./providers/hyperv/hyperv-console.js";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openStorage } from "@hitchlet/sqlite";
import { createOperationWorker } from "./providers/operation-worker.js";
import { AllocationCreateCalls } from "@hitchlet/execution-engine";
import { createConsumerTicketLifecycle } from "./tickets/consumer-ticket-lifecycle.js";
import { createLeaseService } from "./tickets/leases.js";
import { TicketLifecycleEvent, TicketLifecycleEvents } from "@hitchlet/tickets";
import { createTicketService } from "./tickets/tickets.js";
import { createTartRecoveryTick } from "../workflows/recover-execution/tart-recovery.js";
import { PersistentSimulator } from "./providers/simulator.js";
import { LocalSecretStore } from "./local-secret-store.js";
import { SQLiteAccessMaterialStore } from "@hitchlet/sqlite/access";
import { DockerEngineProvider } from "@hitchlet/provider-docker/provider";
import {
  attachDockerToolPack,
  detachDockerToolPack,
  resolveDockerToolPack,
} from "./providers/runtime/runtime-tool-packs.js";
import type { ToolPackRuntimeTarget } from "@hitchlet/tooling";
import { createTartExecutionComposition } from "./providers/tart/tart-runtime-composition.js";
import { ExecutionProviderDispatcher } from "@hitchlet/execution-engine";
import type { ExecutionMode } from "@hitchlet/execution-engine";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import { AdminService } from "../workflows/manage-platform/inventory-admin.js";
import { ImageCacheWorker } from "@hitchlet/images";
import { SQLiteImageCacheStore } from "@hitchlet/sqlite/images";
import { DockerImageCacheProvider } from "@hitchlet/provider-docker/cache";
import type {
  ExecutionPort,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import {
  ControllerBackgroundLoops,
  reconcileLeaseAndExpiryIntents,
  reconcileTicketScheduling,
  refreshProviderObservations,
} from "../entrypoints/background/controller-lanes.js";

const closeHyperVTransports: Array<() => Promise<void>> = [];
function composeHyperV(
  options: Parameters<typeof createHyperVExecutionComposition>[0],
) {
  const composition = createHyperVExecutionComposition(options);
  closeHyperVTransports.push(composition.close);
  return composition;
}
const config = loadConfig(process.env);
const storage = await openStorage(config.DATA_DIR);
const installations = new SQLiteInstallationStore(storage);
const runtimeBindings = new SQLiteRuntimeBindings(storage);
const imageCacheStore = new SQLiteImageCacheStore(storage);
const ticketEvents: TicketLifecycleEvents = new TicketLifecycleEvents();
const maintenance = new MaintenanceService(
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
await maintenance.sampleDisk();
const logStream = new RotatingLog(
  join(config.DATA_DIR, "logs"),
  config.LOG_MAX_BYTES,
  config.LOG_FILES,
);
logStream.on("error", () => {
  void maintenance.noteWriteFailure();
});
let maintenanceRunning: Promise<unknown> | undefined;
let lastRetentionAt = 0;
let consoleCredentials: ConsoleCredentialService | undefined;
const maintenanceTick = () => {
  if (!maintenanceRunning)
    maintenanceRunning = (async () => {
      await consoleCredentials?.cleanup().catch(() => {
        // A retained deletion intent retries next tick; it must not disable disk monitoring.
        app?.log.warn(
          "Console credential cleanup deferred; encrypted reference retained",
        );
      });
      const health = await maintenance.sampleDisk();
      if (
        health.admission.startsWith("disk_") ||
        Date.now() - lastRetentionAt >= 300_000
      ) {
        await maintenance.maintain();
        lastRetentionAt = Date.now();
      }
    })()
      .catch(() => {
        app?.log.warn(
          "Operational maintenance failed; inspect system health before reopening admission",
        );
      })
      .finally(() => {
        maintenanceRunning = undefined;
      });
};
const maintenanceTimer = setInterval(maintenanceTick, 5_000);
maintenanceTimer.unref();
const controlsReady = await recoveryControlsReady(storage);
const secrets = config.HITCHLET_SECRET_KEY_FILE
  ? await LocalSecretStore.open(
      config.DATA_DIR,
      config.HITCHLET_SECRET_KEY_FILE,
    )
  : undefined;
const directDocker = secrets
  ? new DockerSshConnections(storage, secrets)
  : undefined;
consoleCredentials = secrets
  ? new ConsoleCredentialService(
      new ConsoleCredentialStore(storage),
      new SQLiteConsoleCredentialIdempotencyStore(storage),
      new SQLiteLeaseAccessReadStore(storage),
      secrets,
      createHyperVCredentialExecutor(storage, secrets),
      new LeaseTiming(),
      config.HITCHLET_CONSOLE_PASSWORDS,
    )
  : undefined;
let recoveryState: "ready" | "recovering" | "unavailable" = controlsReady
  ? "ready"
  : "recovering";
const cleanupLane = new AbortController();
let backgroundLoops: ControllerBackgroundLoops | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

/**
 * Reports an image retry failure without changing the health of Ticket scheduling.
 * @param error - Original error from image admission reconciliation.
 */
function reportValidationRetryFailure(error: unknown): void {
  const fields = backgroundFailureLogFields("image-validation-retry", error);
  const message = "Image validation retry failed";
  if (app) app.log.error(fields, message);
  else
    logStream.write(
      `${JSON.stringify({ ...fields, level: 50, msg: message })}\n`,
    );
}

try {
  // Every serving process owns a new controller epoch, including observation-only mode.
  // Opening a ledger for CLI/tests does not implicitly acquire control.
  await installations.advanceControllerEpoch();
  if (config.EXECUTION_MODE === "simulator" && controlsReady) {
    recoveryState = "recovering";
    const installation = await installations.read();
    if (!installation)
      throw new Error(
        "Simulator is not initialized. Run `pnpm --filter @hitchlet/backend init:simulator` and restart.",
      );
    const configuredExecutions: Partial<Record<ExecutionMode, ExecutionPort>> =
      {
        simulator: new PersistentSimulator(config.SIMULATOR_DATA_DIR!),
      };
    if (secrets) {
      configuredExecutions.docker = new DockerEngineProvider(
        (plan) =>
          resolveDockerRuntime(
            storage,
            secrets,
            plan,
            Number(installation.controllerEpoch),
          ),
        new SQLiteAccessMaterialStore(storage, secrets),
      );
      configuredExecutions.tart = createTartExecutionComposition({
        storage,
        secrets,
        installationId: installation.installationId,
        controllerEpoch: Number(installation.controllerEpoch),
        enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      }).execution;
      configuredExecutions.hyperv = composeHyperV({
        storage,
        secrets,
        installationId: installation.installationId,
        controllerEpoch: Number(installation.controllerEpoch),
        enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      }).execution;
    }
    const worker = createOperationWorker({
      createCalls: new AllocationCreateCalls(),
      events: ticketEvents,
      storage,
      execution: new ExecutionProviderDispatcher(
        configuredExecutions,
        configuredExecutionModes(config.EXECUTION_MODE),
      ),
      installationId: installation.installationId,
      controllerEpoch: Number(installation.controllerEpoch),
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const tickets = createTicketService({
      storage,
      installationId: installation.installationId,
      controllerEpoch: Number(installation.controllerEpoch),
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const leases = createLeaseService(storage);
    const consumerLifecycle = createConsumerTicketLifecycle(storage, leases);
    await tickets.refreshSimulatorFixtureObservation();
    await worker.reconcileBeforeScheduling(reportValidationRetryFailure);
    await leases.reconcilePending();
    let reconciling = false;
    const tick = async () => {
      if (reconciling) return;
      reconciling = true;
      try {
        await tickets.refreshSimulatorFixtureObservation();
        await reconcileTicketScheduling(
          worker,
          tickets,
          reportValidationRetryFailure,
        );
      } finally {
        reconciling = false;
      }
    };
    await tick();
    recoveryState = "ready";
    let mainWorkHealthy = true;
    let intentWorkHealthy = true;
    const refreshSimulatorRecovery = () => {
      recoveryState =
        mainWorkHealthy && intentWorkHealthy ? "ready" : "unavailable";
    };
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: tick,
      reconcileLeaseIntents: () =>
        reconcileLeaseAndExpiryIntents(leases, worker, consumerLifecycle),
      onReconcileSuccess: () => {
        mainWorkHealthy = true;
        refreshSimulatorRecovery();
      },
      onLeaseSuccess: () => {
        intentWorkHealthy = true;
        refreshSimulatorRecovery();
      },
      onFailure: (kind, error) => {
        if (kind === "reconcile") mainWorkHealthy = false;
        if (kind === "lease") intentWorkHealthy = false;
        refreshSimulatorRecovery();
        app?.log.error(
          backgroundFailureLogFields(kind, error),
          "Simulator background work failed",
        );
      },
    });
  } else if (
    (config.EXECUTION_MODE === "docker" ||
      config.EXECUTION_MODE === "registered") &&
    controlsReady
  ) {
    recoveryState = "recovering";
    if (!secrets)
      throw new Error("Docker mode requires the encrypted secret store");
    const installation = await installations.read();
    if (!installation)
      throw new Error(
        "Installation is not initialized. Initialize the control ledger before starting Docker mode.",
      );
    const epoch = Number(installation.controllerEpoch);
    const admin = new AdminService(
      storage,
      Date.now,
      (versionRef) => secrets.get(versionRef),
      (input) => tartRuntimeFactsForRevision(input, secrets),
      configuredExecutionModes(config.EXECUTION_MODE),
      (input) => hyperVRuntimeFactsForRevision(input, secrets),
      directDocker ? (revisionId) => directDocker.probe(revisionId) : undefined,
    );
    const accessMaterials = new SQLiteAccessMaterialStore(storage, secrets);
    const execution = new DockerEngineProvider(
      (plan) => resolveDockerRuntime(storage, secrets, plan, epoch),
      accessMaterials,
    );
    const configuredExecutions: Partial<Record<ExecutionMode, ExecutionPort>> =
      {
        docker: execution,
        tart: createTartExecutionComposition({
          storage,
          secrets,
          installationId: installation.installationId,
          controllerEpoch: epoch,
          enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
        }).execution,
        hyperv: composeHyperV({
          storage,
          secrets,
          installationId: installation.installationId,
          controllerEpoch: epoch,
          enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
        }).execution,
      };
    if (config.SIMULATOR_DATA_DIR)
      configuredExecutions.simulator = new PersistentSimulator(
        config.SIMULATOR_DATA_DIR,
      );
    const dispatchedExecution = new ExecutionProviderDispatcher(
      configuredExecutions,
      configuredExecutionModes(config.EXECUTION_MODE),
    );
    const imageCache = new ImageCacheWorker(
      imageCacheStore,
      new DockerImageCacheProvider((operation) =>
        requireDockerSsh().forImageCacheOperation(operation),
      ),
      async (operation) => {
        if (!(await admissionOpen(storage))) return undefined;
        const node = await runtimeBindings.nodeRuntimeProfile(
          operation.nodeId,
          operation.runtimeIdentityId,
        );
        if (!node) return undefined;
        const profile = NodeRuntimeConfigSchema.parse(node.runtimeProfile);
        const facts = await runtimeClient(profile, secrets).storageFacts({
          requestId: randomUUID(),
          installationId: node.installationId,
          runtimeIdentityId: operation.runtimeIdentityId,
          nativeEngineId: operation.nativeEngineId,
          mounts: [],
        });
        return {
          verified: true,
          evidenceId: facts.requestId,
          observedAtMs: facts.receivedAtMs,
          sampledAtMs: facts.observedAtMs,
          availableMiB: facts.imageStore.availableMiB,
          requiredMiB: operation.sizeMiB ?? config.IMAGE_PULL_BUDGET_MIB,
          lowWaterMiB: config.DISK_LOW_WATER_MIB,
        };
      },
    );
    const worker = createOperationWorker({
      createCalls: new AllocationCreateCalls(),
      cleanupLane: cleanupLane.signal,
      events: ticketEvents,
      storage,
      execution: dispatchedExecution,
      installationId: installation.installationId,
      controllerEpoch: epoch,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const tickets = createTicketService({
      storage,
      installationId: installation.installationId,
      controllerEpoch: epoch,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const leases = createLeaseService(storage);
    const consumerLifecycle = createConsumerTicketLifecycle(storage, leases);
    let mainWorkHealthy = false;
    let cleanupWorkHealthy = false;
    let intentWorkHealthy = false;
    const refreshDockerRecovery = () => {
      recoveryState =
        mainWorkHealthy && cleanupWorkHealthy && intentWorkHealthy
          ? "ready"
          : "unavailable";
    };
    const observeDisks = async (): Promise<void> => {
      const nodes = await runtimeBindings.dockerNodes();
      const disks: Record<string, unknown> = {};
      for (const node of nodes) {
        const observedAtMs = Date.now();
        try {
          const profile = NodeRuntimeConfigSchema.parse(node.runtimeProfile());
          const facts = await runtimeClient(profile, secrets).storageFacts({
            requestId: randomUUID(),
            installationId: installation!.installationId,
            runtimeIdentityId: node.runtimeIdentityId,
            nativeEngineId: node.nativeEngineId,
            mounts: [],
          });
          const availableMiB = facts.imageStore.availableMiB;
          const state =
            availableMiB <= config.DISK_RESERVE_MIB
              ? "full"
              : availableMiB <= config.DISK_LOW_WATER_MIB
                ? "low"
                : "healthy";
          disks[node.id] = {
            nodeId: node.id,
            state,
            availableMiB,
            observedAtMs: facts.receivedAtMs,
            sampledAtMs: facts.observedAtMs,
            reserveMiB: config.DISK_RESERVE_MIB,
          };
          if (state !== "healthy") {
            const candidates = await imageCacheStore.evictionCandidates(
              node.id,
              Date.now(),
            );
            for (const candidate of candidates)
              await admin.planCacheEviction({
                nodeId: node.id,
                artifactId: candidate,
              });
          }
        } catch {
          disks[node.id] = {
            nodeId: node.id,
            state: "unknown",
            availableMiB: null,
            observedAtMs,
            reserveMiB: config.DISK_RESERVE_MIB,
          };
        }
      }
      await replaceRuntimeDiskObservations(storage, disks);
    };
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: () =>
        refreshProviderObservations(
          admin,
          observeDisks,
          config.EXECUTION_MODE === "registered",
        ),
      reconcile: () =>
        reconcileTicketScheduling(
          worker,
          tickets,
          reportValidationRetryFailure,
        ),
      reconcileCleanup: () => reconcileCleanupAndWakeScheduling(worker),
      reconcileCache: () => imageCache.reconcile(),
      reconcileLeaseIntents: () =>
        reconcileLeaseAndExpiryIntents(leases, worker, consumerLifecycle),
      onReconcileSuccess: () => {
        mainWorkHealthy = true;
        refreshDockerRecovery();
      },
      onLeaseSuccess: () => {
        intentWorkHealthy = true;
        refreshDockerRecovery();
      },
      onCleanupSuccess: () => {
        cleanupWorkHealthy = true;
        refreshDockerRecovery();
      },
      onFailure: (kind, error) => {
        if (kind === "reconcile") mainWorkHealthy = false;
        if (kind === "cleanup") cleanupWorkHealthy = false;
        if (kind === "lease") intentWorkHealthy = false;
        refreshDockerRecovery();
        app?.log.error(
          backgroundFailureLogFields(kind, error),
          kind === "observation"
            ? "Provider observation refresh failed"
            : kind === "cache"
              ? "Docker image-cache reconciliation failed"
              : kind === "lease"
                ? "Docker lease and expiry reconciliation failed"
                : kind === "cleanup"
                  ? "Docker allocation cleanup reconciliation failed"
                  : "Docker reconciliation failed",
        );
      },
    });
  } else if (
    (config.EXECUTION_MODE === "tart" || config.EXECUTION_MODE === "hyperv") &&
    controlsReady
  ) {
    // Concrete runtime, template, access and resource checks determine Tart eligibility.
    recoveryState = "recovering";
    if (!secrets)
      throw new Error("Tart mode requires the encrypted secret store");
    const installation = await installations.read();
    if (!installation)
      throw new Error(
        "Installation is not initialized. Initialize the control ledger before native VM mode.",
      );
    const epoch = Number(installation.controllerEpoch);
    const composition = (
      config.EXECUTION_MODE === "hyperv"
        ? composeHyperV
        : createTartExecutionComposition
    )({
      storage,
      secrets,
      events: ticketEvents,
      installationId: installation.installationId,
      controllerEpoch: epoch,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      otherExecutionProviders: {
        docker: new DockerEngineProvider(
          (plan) => resolveDockerRuntime(storage, secrets, plan, epoch),
          new SQLiteAccessMaterialStore(storage, secrets),
        ),
        ...(config.SIMULATOR_DATA_DIR
          ? {
              simulator: new PersistentSimulator(config.SIMULATOR_DATA_DIR),
            }
          : {}),
      },
    });
    const { worker, tickets, leases } = composition;
    const consumerLifecycle = createConsumerTicketLifecycle(storage, leases);
    const admin = new AdminService(
      storage,
      Date.now,
      (versionRef) => secrets.get(versionRef),
      (input) => tartRuntimeFactsForRevision(input, secrets),
      configuredExecutionModes(config.EXECUTION_MODE),
      (input) => hyperVRuntimeFactsForRevision(input, secrets),
      directDocker ? (revisionId) => directDocker.probe(revisionId) : undefined,
    );
    const tick = createTartRecoveryTick({
      worker,
      tickets,
      leases,
      onValidationFailure: reportValidationRetryFailure,
    });
    let mainWorkHealthy = false;
    let cleanupWorkHealthy = false;
    let intentWorkHealthy = false;
    let initialRecoveryFailed = false;
    const refreshTartRecovery = () => {
      recoveryState =
        mainWorkHealthy && cleanupWorkHealthy && intentWorkHealthy
          ? "ready"
          : initialRecoveryFailed
            ? "unavailable"
            : "recovering";
    };
    refreshTartRecovery();
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: () =>
        config.EXECUTION_MODE === "hyperv"
          ? admin.refreshHyperVObservations()
          : admin.refreshTartObservations(),
      reconcile: tick,
      reconcileCleanup: () => reconcileCleanupAndWakeScheduling(worker),
      reconcileLeaseIntents: () =>
        reconcileLeaseAndExpiryIntents(leases, worker, consumerLifecycle),
      onReconcileSuccess: () => {
        mainWorkHealthy = true;
        refreshTartRecovery();
      },
      onLeaseSuccess: () => {
        intentWorkHealthy = true;
        refreshTartRecovery();
      },
      onCleanupSuccess: () => {
        cleanupWorkHealthy = true;
        refreshTartRecovery();
      },
      onFailure: (kind, error) => {
        if (kind === "reconcile") mainWorkHealthy = false;
        if (kind === "cleanup") cleanupWorkHealthy = false;
        if (kind === "lease") intentWorkHealthy = false;
        if (kind === "reconcile") initialRecoveryFailed = true;
        refreshTartRecovery();
        app?.log.error(
          backgroundFailureLogFields(kind, error),
          kind === "lease"
            ? "Tart lease and expiry reconciliation failed"
            : kind === "cleanup"
              ? "Tart allocation cleanup reconciliation failed"
              : "Tart operation reconciliation failed",
        );
      },
    });
  }
  ticketEvents.subscribe(TicketLifecycleEvent.Queued, wakeTicketScheduling);
  ticketEvents.subscribe(TicketLifecycleEvent.Provisioned, wakeTicketLease);
  ticketEvents.subscribe(TicketLifecycleEvent.Closing, wakeTicketCleanup);
  app = await buildApp(config, {
    storage,
    ticketEvents,
    maintenance,
    logStream,
    recoveryState: () => recoveryState,
    ...(secrets
      ? {
          secrets,
          console: createHyperVConsoleExecutor(storage, secrets),
          ...(consoleCredentials ? { consoleCredentials } : {}),
          tartFactsForRevision: (input) =>
            tartRuntimeFactsForRevision(input, secrets),
          hyperVFactsForRevision: (input) =>
            hyperVRuntimeFactsForRevision(input, secrets),
          mountToolPack: mountToolPackOnDocker,
          unmountToolPack: unmountToolPackOnDocker,
          resolveToolPack: resolveToolPackOnDocker,
        }
      : {}),
  });
  app.addHook("onClose", async () => {
    cleanupLane.abort();
    clearInterval(maintenanceTimer);
    await maintenanceRunning;
    await backgroundLoops?.close();
    ticketEvents.dispose();
    await Promise.all(closeHyperVTransports.map((close) => close()));
    logStream.end();
    await storage.close();
  });
  backgroundLoops?.start();
  maintenanceTick();
} catch (error) {
  cleanupLane.abort();
  await backgroundLoops?.close();
  ticketEvents.dispose();
  await Promise.all(closeHyperVTransports.map((close) => close()));
  await storage.close().catch(() => undefined);
  throw error;
}

/** Wakes scheduling after a committed consumer application. */
function wakeTicketScheduling(): void {
  backgroundLoops?.wakeReconcile();
}

/** Gives the existing queue a scheduling pass after cleanup processes an allocation. */
async function reconcileCleanupAndWakeScheduling(
  worker: Pick<
    ReturnType<typeof createOperationWorker>,
    "reconcileCleanupLane"
  >,
): Promise<void> {
  if ((await worker.reconcileCleanupLane()) > 0) wakeTicketScheduling();
}

/** Wakes lease finalization after the Provider commits readiness. */
function wakeTicketLease(): void {
  backgroundLoops?.wakeLease();
}

/** Wakes cleanup after the Ticket records the termination intent. */
function wakeTicketCleanup(): void {
  backgroundLoops?.wakeCleanup();
}

/**
 * Returns the Controller's configured access to enrolled Docker Engines.
 * @returns Direct Docker binding backed by the enabled encrypted store.
 */
function requireDockerSsh(): DockerSshConnections {
  if (!directDocker)
    throw new Error("Docker SSH credential store is unavailable");
  return directDocker;
}

async function resolveDockerRuntime(
  storage: Awaited<ReturnType<typeof openStorage>>,
  secrets: LocalSecretStore,
  plan: ProvisionPlan,
  controllerEpoch: number,
) {
  // Resource identity and network/storage meaning stay frozen. Transport keys
  // follow the current activated connection and Agent credentials on the exact
  // Node, so revoking an old key does not strand an accepted cleanup obligation.
  const binding = new SQLiteRuntimeBindings(storage);
  const row = await binding.dockerAllocation(plan.identity);
  if (!row)
    throw new Error(
      "The operation's frozen Docker connection revision or exact Node is unavailable",
    );
  const nodeConfig = plan.runtimeConfig;
  if (!nodeConfig)
    throw new Error(
      "The Docker operation has no frozen Runtime Agent configuration",
    );
  const runtimeProfile = NodeRuntimeConfigSchema.parse({
    ...NodeRuntimeConfigSchema.parse(nodeConfig.runtimeProfile),
    runtimeAgent: NodeRuntimeConfigSchema.parse(row.runtimeProfile)
      .runtimeAgent,
  });
  if (!row.protection)
    throw new Error("Current platform management protection is unavailable");
  const effectiveProtection = NodeRuntimeConfigSchema.parse({
    ...runtimeProfile,
    managementDenyRevisionId: row.protection.revisionId,
    managementDenyRules: row.protection.rules,
  });
  if (plan.executionPhase !== "cleanup")
    for (const mount of plan.resolved.mounts)
      if (mount.secretVersionRef) await secrets.get(mount.secretVersionRef);
  if (new URL(row.endpointRef).protocol !== "ssh:")
    throw new Error(
      "Docker execution requires an active native SSH connection",
    );
  const connection = {
    transport: await requireDockerSsh().forRevision(row.revisionId),
  };
  const agent = runtimeProfile.runtimeAgent;
  const network = runtimeClient(runtimeProfile, secrets);
  await binding.recordTransportRevision(
    plan.identity.operationId,
    row.revisionId,
  );
  return {
    ...connection,
    engineId: row.nativeEngineId,
    providerEvidence: row.providerEvidence,
    agentId: agent.id,
    controllerEpoch,
    networkCidrBase: runtimeProfile.networkCidrBase,
    ingressSourceCidrs: plan.resolved.network.allowedIngressSourceCidrs,
    effectiveDenyRevisionId: effectiveProtection.managementDenyRevisionId,
    accessHost: runtimeProfile.accessHost,
    userlandProxy: runtimeProfile.userlandProxy,
    managementDenyRules: [
      ...runtimeProfile.managementDenyRules,
      ...effectiveProtection.managementDenyRules,
    ],
    runtimeNetwork: network,
    storageLowWaterMiB: config.DISK_LOW_WATER_MIB,
    storageReserveMiB: config.DISK_RESERVE_MIB,
    storageFacts: (
      request: import("@hitchlet/contracts/internal").RuntimeStorageRequest,
    ) => network.storageFacts(request),
    toolPackAction: (
      action: import("@hitchlet/contracts/internal").RuntimeToolPackAction,
    ) =>
      performRuntimeToolPackAction(
        runtimeAgentTransport(runtimeProfile, secrets),
        action,
        plan.cleanupAuthorization?.liveClaim
          ? { signal: plan.cleanupAuthorization.liveClaim.signal }
          : plan.deadlineMs,
      ),
  };
}

/**
 * Sends a mount command under the current Controller installation identity.
 * @param target - Frozen original container subject.
 * @param digest - Registered immutable package.
 * @param operationId - Approved durable mount action identity.
 * @param toolId - Configured package key.
 * @param revalidate - Confirms the same Lease and workload after loading Runtime credentials.
 */
async function mountToolPackOnDocker(
  target: ToolPackRuntimeTarget,
  digest: string,
  operationId: string,
  toolId: string,
  revalidate: () => Promise<void>,
): Promise<void> {
  const installation = await installations.read();
  if (!secrets || !installation)
    throw new Error("Controller tool Runtime is unavailable");
  await attachDockerToolPack(
    storage,
    secrets,
    installation.installationId,
    target,
    digest,
    operationId,
    toolId,
    revalidate,
  );
}

async function unmountToolPackOnDocker(
  target: ToolPackRuntimeTarget,
  operationId: string,
  toolId: string,
  revalidate: () => Promise<void>,
): Promise<void> {
  const installation = await installations.read();
  if (!secrets || !installation)
    throw new Error("Controller tool Runtime is unavailable");
  await detachDockerToolPack(
    storage,
    secrets,
    installation.installationId,
    target,
    toolId,
    operationId,
    revalidate,
  );
}

async function resolveToolPackOnDocker(
  target: ToolPackRuntimeTarget,
  toolId: string,
  revalidate: () => Promise<void>,
) {
  const installation = await installations.read();
  if (!secrets || !installation)
    throw new Error("Controller tool Runtime is unavailable");
  return resolveDockerToolPack(
    storage,
    secrets,
    installation.installationId,
    target,
    toolId,
    revalidate,
  );
}

const close = async () => app?.close();
process.once("SIGINT", () => {
  void close().then(() => process.exit(0));
});
process.once("SIGTERM", () => {
  void close().then(() => process.exit(0));
});
try {
  await app!.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  cleanupLane.abort();
  await backgroundLoops?.close();
  await Promise.all(closeHyperVTransports.map((close) => close()));
  await storage.close().catch(() => undefined);
  throw error;
}
