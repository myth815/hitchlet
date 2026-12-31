import { openController } from "./storage.js";
import type { DockerSshConnections } from "./providers/runtime/docker-connections.js";
import { configuredExecutionModes } from "./providers/execution-registry.js";
import { runtimeClient } from "./providers/runtime/runtime-credentials.js";
import { backgroundFailureLogFields } from "./logging/background-failures.js";
import { ObservationWorkers } from "../workflows/manage-environment/observation-workers.js";
import { RotatingLog } from "./logging/rotating-log.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { AllocationCreateCalls } from "@hitchlet/execution-engine";
import { TicketLifecycleEvent, TicketLifecycleEvents } from "@hitchlet/tickets";
import { createTartRecoveryTick } from "../workflows/recover-execution/tart-recovery.js";
import { PersistentSimulator } from "./providers/simulator.js";
import { ExecutionProviderDispatcher } from "@hitchlet/execution-engine";
import type { ExecutionMode } from "@hitchlet/execution-engine";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import { ImageCacheWorker } from "@hitchlet/images";
import { DockerImageCacheProvider } from "@hitchlet/provider-docker/cache";
import type { ExecutionPort } from "@hitchlet/execution-contract";
import { ControllerBackgroundLoops } from "../entrypoints/background/controller-lanes.js";
import {
  reconcileLeaseAndExpiryIntents,
  reserveWaitingTickets,
  refreshProviderObservations,
} from "../workflows/provision-environment/scheduling.js";

const closeHyperVTransports: Array<() => Promise<void>> = [];
const closeNativeObservations: Array<() => Promise<void>> = [];
const config = loadConfig(process.env);
const ticketEvents = new TicketLifecycleEvents();
const controller = await openController(config, ticketEvents);
const {
  installations,
  maintenance,
  devices,
  tenant,
  execution,
  observations,
  secrets,
} = controller;
const { admin, directDocker } = devices;
const { imageCacheStore, runtimeBindings } = observations;
const {
  createOperationWorker,
  createDockerExecution,
  createTartExecutionComposition,
} = execution;
const {
  createTicketService,
  createLeaseService,
  createConsumerTicketLifecycle,
} = tenant;

function composeHyperV(
  options: Parameters<typeof execution.createHyperVExecutionComposition>[0],
) {
  const composition = execution.createHyperVExecutionComposition(options);
  closeHyperVTransports.push(composition.close);
  return composition;
}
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
const consoleCredentials = controller.consoleCredentials;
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
        controller.reclaimCheckoutStorage();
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
const controlsReady = await controller.recoveryControlsReady();
let recoveryState: "ready" | "recovering" | "unavailable" = controlsReady
  ? "ready"
  : "recovering";
const cleanupLane = new AbortController();
let backgroundLoops: ControllerBackgroundLoops | undefined;
let app: Awaited<ReturnType<typeof controller.http>> | undefined;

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
      configuredExecutions.docker = createDockerExecution(
        secrets,
        Number(installation.controllerEpoch),
        requireDockerSsh(),
        {
          lowWaterMiB: config.DISK_LOW_WATER_MIB,
          reserveMiB: config.DISK_RESERVE_MIB,
        },
      );
      configuredExecutions.tart = createTartExecutionComposition({
        devices: devices.deviceVmRuntime,
        secrets,
        installationId: installation.installationId,
        controllerEpoch: Number(installation.controllerEpoch),
        enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      }).execution;
      configuredExecutions.hyperv = composeHyperV({
        devices: devices.deviceVmRuntime,
        secrets,
        installationId: installation.installationId,
        controllerEpoch: Number(installation.controllerEpoch),
        enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      }).execution;
    }
    execution.bindCheckoutProviders(configuredExecutions);
    const worker = createOperationWorker({
      createCalls: new AllocationCreateCalls(),
      events: ticketEvents,
      cleanupLane: cleanupLane.signal,
      integrityLane: cleanupLane.signal,
      execution: new ExecutionProviderDispatcher(
        configuredExecutions,
        configuredExecutionModes(config.EXECUTION_MODE),
      ),
      installationId: installation.installationId,
      controllerEpoch: Number(installation.controllerEpoch),
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const tickets = createTicketService({
      installationId: installation.installationId,
      controllerEpoch: Number(installation.controllerEpoch),
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const leases = createLeaseService();
    const consumerLifecycle = createConsumerTicketLifecycle(leases);
    await tickets.refreshSimulatorFixtureObservation();
    await worker.reconcileBeforeScheduling(reportValidationRetryFailure);
    await worker.reconcileAllocationCleanup();
    await worker.reconcileIntegrityAudits();
    await leases.reconcilePending();
    const tick = async () => {
      await tickets.refreshSimulatorFixtureObservation();
      return placeWaitingTickets(worker, tickets);
    };
    await tick();
    await worker.reconcileOperations();
    recoveryState = "ready";
    let mainWorkHealthy = true;
    let provisionWorkHealthy = true;
    let cleanupWorkHealthy = true;
    let intentWorkHealthy = true;
    const refreshSimulatorRecovery = () => {
      recoveryState =
        mainWorkHealthy &&
        provisionWorkHealthy &&
        cleanupWorkHealthy &&
        intentWorkHealthy
          ? "ready"
          : "unavailable";
    };
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: tick,
      reconcileProvision: () => worker.reconcileOperations(),
      reconcileCleanup: () => reconcileCleanupAndWakeScheduling(worker),
      reconcileNetworks: () =>
        controller.reconcileManagedNetworks(cleanupLane.signal),
      reconcileIntegrity: () => worker.reconcileIntegrityAudits(),
      onCleanupSuccess: () => {
        cleanupWorkHealthy = true;
        refreshSimulatorRecovery();
      },
      onProvisionSuccess: () => {
        provisionWorkHealthy = true;
        refreshSimulatorRecovery();
      },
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
        if (kind === "provision") provisionWorkHealthy = false;
        if (kind === "cleanup") cleanupWorkHealthy = false;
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
    const dockerExecution = createDockerExecution(
      secrets,
      epoch,
      requireDockerSsh(),
      {
        lowWaterMiB: config.DISK_LOW_WATER_MIB,
        reserveMiB: config.DISK_RESERVE_MIB,
      },
    );
    const configuredExecutions: Partial<Record<ExecutionMode, ExecutionPort>> =
      {
        docker: dockerExecution,
        tart: createTartExecutionComposition({
          devices: devices.deviceVmRuntime,
          secrets,
          installationId: installation.installationId,
          controllerEpoch: epoch,
          enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
        }).execution,
        hyperv: composeHyperV({
          devices: devices.deviceVmRuntime,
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
    const imageObservations = new ObservationWorkers(4);
    closeNativeObservations.push(() => imageObservations.close());
    const imageCache = new ImageCacheWorker(
      imageCacheStore,
      new DockerImageCacheProvider((operation) =>
        requireDockerSsh().forImageCacheOperation(operation),
      ),
      imageObservations,
      cleanupLane.signal,
    );
    execution.bindCheckoutProviders(configuredExecutions);
    const worker = createOperationWorker({
      createCalls: new AllocationCreateCalls(),
      cleanupLane: cleanupLane.signal,
      integrityLane: cleanupLane.signal,
      events: ticketEvents,
      execution: dispatchedExecution,
      installationId: installation.installationId,
      controllerEpoch: epoch,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const tickets = createTicketService({
      installationId: installation.installationId,
      controllerEpoch: epoch,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
    });
    const leases = createLeaseService();
    const consumerLifecycle = createConsumerTicketLifecycle(leases);
    let mainWorkHealthy = false;
    let provisionWorkHealthy = false;
    let cleanupWorkHealthy = false;
    let intentWorkHealthy = false;
    const refreshDockerRecovery = () => {
      recoveryState =
        mainWorkHealthy &&
        provisionWorkHealthy &&
        cleanupWorkHealthy &&
        intentWorkHealthy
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
          const facts = await runtimeClient(
            profile,
            secrets,
            undefined,
            await requireDockerSsh().runtimeStreamForRevision(
              node.connectionRevisionId,
              profile.runtimeAgent,
            ),
          ).storageFacts({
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
      await observations.replaceDisks(disks);
    };
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: async () => {
        await refreshProviderObservations(
          admin,
          observeDisks,
          config.EXECUTION_MODE === "registered",
        );
        await execution.qualifyCheckoutProviders();
      },
      reconcile: () => placeWaitingTickets(worker, tickets),
      reconcileProvision: () => worker.reconcileOperations(),
      onProvisionSuccess: () => {
        provisionWorkHealthy = true;
        refreshDockerRecovery();
      },
      reconcileCleanup: () => reconcileCleanupAndWakeScheduling(worker),
      reconcileNetworks: () =>
        controller.reconcileManagedNetworks(cleanupLane.signal),
      reconcileIntegrity: () => worker.reconcileIntegrityAudits(),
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
        if (kind === "provision") provisionWorkHealthy = false;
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
                : kind === "integrity"
                  ? "Native allocation integrity observation failed"
                  : kind === "cleanup"
                    ? "Docker allocation cleanup reconciliation failed"
                    : kind === "network"
                      ? "Managed network reconciliation failed"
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
      devices: devices.deviceVmRuntime,
      secrets,
      cleanupLane: cleanupLane.signal,
      integrityLane: cleanupLane.signal,
      events: ticketEvents,
      installationId: installation.installationId,
      controllerEpoch: epoch,
      enabledExecutionMode: configuredExecutionModes(config.EXECUTION_MODE),
      otherExecutionProviders: {
        docker: createDockerExecution(secrets, epoch, requireDockerSsh(), {
          lowWaterMiB: config.DISK_LOW_WATER_MIB,
          reserveMiB: config.DISK_RESERVE_MIB,
        }),
        ...(config.SIMULATOR_DATA_DIR
          ? {
              simulator: new PersistentSimulator(config.SIMULATOR_DATA_DIR),
            }
          : {}),
      },
    });
    const { worker, tickets, leases } = composition;
    const consumerLifecycle = createConsumerTicketLifecycle(leases);
    const tick = createTartRecoveryTick({
      worker,
      tickets,
      leases,
      schedule: () => placeWaitingTickets(worker, tickets),
      onValidationFailure: reportValidationRetryFailure,
    });
    let mainWorkHealthy = false;
    let provisionWorkHealthy = false;
    let cleanupWorkHealthy = false;
    let intentWorkHealthy = false;
    let initialRecoveryFailed = false;
    const refreshTartRecovery = () => {
      recoveryState =
        mainWorkHealthy &&
        provisionWorkHealthy &&
        cleanupWorkHealthy &&
        intentWorkHealthy
          ? "ready"
          : initialRecoveryFailed
            ? "unavailable"
            : "recovering";
    };
    refreshTartRecovery();
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: async () => {
        await (config.EXECUTION_MODE === "hyperv"
          ? admin.refreshHyperVObservations()
          : admin.refreshTartObservations());
        await execution.qualifyCheckoutProviders();
      },
      reconcile: tick,
      reconcileProvision: () => worker.reconcileOperations(),
      onProvisionSuccess: () => {
        provisionWorkHealthy = true;
        refreshTartRecovery();
      },
      reconcileCleanup: () => reconcileCleanupAndWakeScheduling(worker),
      reconcileNetworks: () =>
        controller.reconcileManagedNetworks(cleanupLane.signal),
      reconcileIntegrity: () => worker.reconcileIntegrityAudits(),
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
        if (kind === "provision") provisionWorkHealthy = false;
        if (kind === "cleanup") cleanupWorkHealthy = false;
        if (kind === "lease") intentWorkHealthy = false;
        if (kind === "reconcile" || kind === "provision")
          initialRecoveryFailed = true;
        refreshTartRecovery();
        app?.log.error(
          backgroundFailureLogFields(kind, error),
          kind === "lease"
            ? "Tart lease and expiry reconciliation failed"
            : kind === "integrity"
              ? "Native allocation integrity observation failed"
              : kind === "cleanup"
                ? "Tart allocation cleanup reconciliation failed"
                : kind === "network"
                  ? "Managed network reconciliation failed"
                  : "Tart operation reconciliation failed",
        );
      },
    });
  }
  ticketEvents.subscribe(TicketLifecycleEvent.Queued, wakeTicketScheduling);
  ticketEvents.subscribe(TicketLifecycleEvent.Provisioned, wakeTicketLease);
  ticketEvents.subscribe(TicketLifecycleEvent.Closing, wakeTicketCleanup);
  app = await controller.http({
    logStream,
    recoveryState: () => recoveryState,
  });
  app.addHook("onClose", async () => {
    cleanupLane.abort();
    clearInterval(maintenanceTimer);
    await maintenanceRunning;
    await backgroundLoops?.close();
    await Promise.all(closeNativeObservations.map((close) => close()));
    ticketEvents.dispose();
    await Promise.all(closeHyperVTransports.map((close) => close()));
    logStream.end();
    await controller.close();
  });
  backgroundLoops?.start();
  maintenanceTick();
} catch (error) {
  cleanupLane.abort();
  await backgroundLoops?.close();
  await Promise.all(closeNativeObservations.map((close) => close()));
  ticketEvents.dispose();
  await Promise.all(closeHyperVTransports.map((close) => close()));
  await controller.close().catch(() => undefined);
  throw error;
}

/** Advances admission independently of provider I/O. Startup replay still precedes this pass. */
async function placeWaitingTickets(
  worker: Pick<
    ReturnType<typeof createOperationWorker>,
    "retryBlockedValidations"
  >,
  tickets: Pick<ReturnType<typeof createTicketService>, "reserveNext">,
): Promise<number> {
  await worker.retryBlockedValidations(reportValidationRetryFailure);
  return reserveWaitingTickets(tickets, cleanupLane.signal, () =>
    backgroundLoops?.wakeProvision(),
  );
}

/** Wakes scheduling after a committed consumer application. */
function wakeTicketScheduling(): void {
  backgroundLoops?.wakeReconcile();
}

/** Gives the existing queue a scheduling pass after cleanup processes an allocation. */
async function reconcileCleanupAndWakeScheduling(
  worker: Pick<
    ReturnType<typeof createOperationWorker>,
    "reconcileAllocationCleanup"
  >,
): Promise<void> {
  if ((await worker.reconcileAllocationCleanup()) > 0) {
    wakeTicketScheduling();
    controller.reclaimCheckoutStorage();
  }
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
  await Promise.all(closeNativeObservations.map((close) => close()));
  await Promise.all(closeHyperVTransports.map((close) => close()));
  await controller.close().catch(() => undefined);
  throw error;
}
