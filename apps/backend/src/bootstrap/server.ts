import { SQLiteInstallationStore } from "@hitchlet/sqlite";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import {
  ConsoleCredentialStore,
  SQLiteConsoleCredentialIdempotencyStore,
} from "../access/storage/console-credential-store.js";
import { createHyperVExecutionComposition } from "../execution/adapters/hyperv/hyperv-runtime-composition.js";
import { hyperVRuntimeFactsForRevision } from "../execution/adapters/runtime/runtime-credentials.js";
import { configuredExecutionModes } from "../execution/dispatch/execution-registry.js";
import {
  MaintenanceService,
  admissionOpen,
} from "../maintenance/data-maintenance/maintenance.js";
import {
  runtimeAgentTransport,
  runtimeClient,
  tartRuntimeFactsForRevision,
} from "../execution/adapters/runtime/runtime-credentials.js";
import { performRuntimeToolPackAction } from "../execution/adapters/runtime/runtime-tool-packs.js";
import { backgroundFailureLogFields } from "./logging/background-failures.js";
import { RotatingLog } from "./logging/rotating-log.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ConsoleCredentialService } from "../access/console/console-credentials.js";
import {
  createHyperVCredentialExecutor,
  createHyperVConsoleExecutor,
} from "../execution/adapters/hyperv/hyperv-console.js";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openStorage } from "../persistence/index.js";
import { OperationWorker, AllocationCreateCalls } from "../execution/index.js";
import {
  createConsumerTicketLifecycle,
  createLeaseService,
  TicketLifecycleEvent,
  TicketLifecycleEvents,
  createTicketService,
} from "../tickets/index.js";
import { createTartRecoveryTick } from "../execution/reconciliation/tart-recovery.js";
import { PersistentSimulator } from "../execution/adapters/simulator.js";
import { LocalSecretStore } from "../identity/secrets/secret-store.js";
import { SQLiteAccessMaterialStore } from "../access/storage/access-material-store.js";
import { PortainerExecutionProvider } from "@hitchlet/provider-portainer/provider";
import { attachPortainerToolPack } from "../execution/adapters/runtime/runtime-tool-packs.js";
import type { VsCodeRuntimeTarget } from "../tooling/index.js";
import { createTartExecutionComposition } from "../execution/adapters/tart/tart-runtime-composition.js";
import { ExecutionProviderDispatcher } from "../execution/dispatch/execution-dispatcher.js";
import type { ExecutionMode } from "../execution/dispatch/execution-dispatcher.js";
import { NodeRuntimeConfigSchema } from "../entrypoints/management-http/admin-protocol.js";
import { AdminService } from "../workflows/manage-platform/inventory-admin.js";
import { probePortainer } from "@hitchlet/provider-portainer/probe";
import { ImageCacheWorker } from "../images/cache/image-cache.js";
import { SQLiteImageCacheStore } from "../images/storage/image-cache-store.js";
import { PortainerImageCacheProvider } from "@hitchlet/provider-portainer/cache";
import type {
  ExecutionPort,
  ProvisionPlan,
} from "../execution/ports/execution-port.js";
import {
  ControllerBackgroundLoops,
  reconcileLeaseAndExpiryIntents,
  reconcileTicketScheduling,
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
const recoveryRow = await storage.get<{ recovery_json: string | null }>(
  "SELECT recovery_json FROM system_maintenance WHERE singleton=1",
);
const controlsReady =
  !recoveryRow?.recovery_json ||
  JSON.parse(recoveryRow.recovery_json).stage === "reconciling";
const secrets = config.HITCHLET_SECRET_KEY_FILE
  ? await LocalSecretStore.open(
      config.DATA_DIR,
      config.HITCHLET_SECRET_KEY_FILE,
    )
  : undefined;
consoleCredentials = secrets
  ? new ConsoleCredentialService(
      new ConsoleCredentialStore(storage),
      new SQLiteConsoleCredentialIdempotencyStore(storage),
      new SQLiteLeaseAccessReadStore(storage),
      secrets,
      createHyperVCredentialExecutor(storage, secrets),
      config.HITCHLET_CONSOLE_PASSWORDS,
    )
  : undefined;
let recoveryState: "ready" | "recovering" | "unavailable" = controlsReady
  ? "ready"
  : "recovering";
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
      configuredExecutions.portainer = new PortainerExecutionProvider(
        (plan) =>
          resolvePortainerRuntime(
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
    const worker = new OperationWorker({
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
    (config.EXECUTION_MODE === "portainer" ||
      config.EXECUTION_MODE === "registered") &&
    controlsReady
  ) {
    recoveryState = "recovering";
    if (!secrets)
      throw new Error("Portainer mode requires the encrypted secret store");
    const installation = await installations.read();
    if (!installation)
      throw new Error(
        "Installation is not initialized. Initialize the control ledger before starting Portainer mode.",
      );
    const epoch = Number(installation.controllerEpoch);
    const admin = new AdminService(
      storage,
      probePortainer,
      Date.now,
      config.PORTAINER_ALLOW_LOOPBACK_HTTP,
      (versionRef) => secrets.get(versionRef),
      (input) => tartRuntimeFactsForRevision(input, secrets),
      configuredExecutionModes(config.EXECUTION_MODE),
      (input) => hyperVRuntimeFactsForRevision(input, secrets),
    );
    const accessMaterials = new SQLiteAccessMaterialStore(storage, secrets);
    const execution = new PortainerExecutionProvider(
      (plan) => resolvePortainerRuntime(storage, secrets, plan, epoch),
      accessMaterials,
    );
    const configuredExecutions: Partial<Record<ExecutionMode, ExecutionPort>> =
      {
        portainer: execution,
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
      new SQLiteImageCacheStore(storage),
      new PortainerImageCacheProvider(async (operation) => {
        if (!operation.secretVersionRef)
          throw new Error("Frozen cache connection credential is unavailable");
        return {
          endpointUrl: operation.endpointRef,
          environmentId: operation.providerEndpointId,
          apiKey: await secrets.get(operation.secretVersionRef),
          engineId: operation.nativeEngineId,
        };
      }),
      async (operation) => {
        if (!(await admissionOpen(storage))) return undefined;
        const node = await storage.get<{
          config_json: string;
          installation_id: string;
        }>(
          "SELECT n.config_json,i.installation_id FROM nodes n JOIN installations i ON i.singleton=1 WHERE n.id=? AND n.runtime_identity_id=?",
          [operation.nodeId, operation.runtimeIdentityId],
        );
        if (!node) return undefined;
        const profile = NodeRuntimeConfigSchema.parse(
          JSON.parse(node.config_json).runtimeProfile,
        );
        const facts = await runtimeClient(profile, secrets).storageFacts({
          requestId: randomUUID(),
          installationId: node.installation_id,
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
    const worker = new OperationWorker({
      createCalls: new AllocationCreateCalls(),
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
    const refreshPortainerRecovery = () => {
      recoveryState =
        mainWorkHealthy && cleanupWorkHealthy && intentWorkHealthy
          ? "ready"
          : "unavailable";
    };
    backgroundLoops = new ControllerBackgroundLoops({
      refreshObservations: async () => {
        await admin.refreshPortainerObservations();
        if (config.EXECUTION_MODE === "registered") {
          await admin.refreshTartObservations();
          await admin.refreshHyperVObservations();
        }
        const nodes = await storage.all<{
          id: string;
          runtime_identity_id: string;
          native_id: string;
          config_json: string;
        }>(
          "SELECT n.id,n.runtime_identity_id,r.native_id,n.config_json FROM nodes n JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.backend_kind='portainer'",
        );
        const disks: Record<string, unknown> = {};
        for (const node of nodes) {
          const observedAtMs = Date.now();
          try {
            const profile = NodeRuntimeConfigSchema.parse(
              JSON.parse(node.config_json).runtimeProfile,
            );
            const facts = await runtimeClient(profile, secrets).storageFacts({
              requestId: randomUUID(),
              installationId: installation!.installationId,
              runtimeIdentityId: node.runtime_identity_id,
              nativeEngineId: node.native_id,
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
              const candidates = await storage.all<{
                image_artifact_id: string;
              }>(
                "SELECT c.image_artifact_id FROM image_caches c JOIN image_artifacts artifact ON artifact.id=c.image_artifact_id WHERE c.node_id=? AND c.observed_state='ready' AND (c.pinned_until_ms IS NULL OR c.pinned_until_ms<=?) ORDER BY COALESCE((SELECT max(a.updated_at_ms) FROM allocations a JOIN image_artifacts used ON used.id=a.image_artifact_id WHERE a.node_id=c.node_id AND used.content_digest=artifact.content_digest),c.digest_verified_at_ms,0) LIMIT 8",
                [node.id, Date.now()],
              );
              for (const candidate of candidates)
                await admin.planCacheEviction({
                  nodeId: node.id,
                  artifactId: candidate.image_artifact_id,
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
        await storage.run(
          "UPDATE system_maintenance SET runtime_disks_json=? WHERE singleton=1",
          [JSON.stringify(disks)],
        );
      },
      reconcile: () =>
        reconcileTicketScheduling(
          worker,
          tickets,
          reportValidationRetryFailure,
        ),
      reconcileCleanup: () => worker.reconcileCleanupLane(),
      reconcileCache: () => imageCache.reconcile(),
      reconcileLeaseIntents: () =>
        reconcileLeaseAndExpiryIntents(leases, worker, consumerLifecycle),
      onReconcileSuccess: () => {
        mainWorkHealthy = true;
        refreshPortainerRecovery();
      },
      onLeaseSuccess: () => {
        intentWorkHealthy = true;
        refreshPortainerRecovery();
      },
      onCleanupSuccess: () => {
        cleanupWorkHealthy = true;
        refreshPortainerRecovery();
      },
      onFailure: (kind, error) => {
        if (kind === "reconcile") mainWorkHealthy = false;
        if (kind === "cleanup") cleanupWorkHealthy = false;
        if (kind === "lease") intentWorkHealthy = false;
        refreshPortainerRecovery();
        app?.log.error(
          backgroundFailureLogFields(kind, error),
          kind === "observation"
            ? "Portainer observation refresh failed"
            : kind === "cache"
              ? "Portainer image-cache reconciliation failed"
              : kind === "lease"
                ? "Portainer lease and expiry reconciliation failed"
                : kind === "cleanup"
                  ? "Portainer allocation cleanup reconciliation failed"
                  : "Portainer reconciliation failed",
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
        portainer: new PortainerExecutionProvider(
          (plan) => resolvePortainerRuntime(storage, secrets, plan, epoch),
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
      probePortainer,
      Date.now,
      false,
      (versionRef) => secrets.get(versionRef),
      (input) => tartRuntimeFactsForRevision(input, secrets),
      configuredExecutionModes(config.EXECUTION_MODE),
      (input) => hyperVRuntimeFactsForRevision(input, secrets),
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
      reconcileCleanup: () => worker.reconcileCleanupLane(),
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
    consumerTicketsByDefault: true,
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
          mountVsCode: mountVsCodeOnPortainer,
        }
      : {}),
  });
  app.addHook("onClose", async () => {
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

/** Wakes lease finalization after the Provider commits readiness. */
function wakeTicketLease(): void {
  backgroundLoops?.wakeLease();
}

/** Wakes cleanup after the Ticket records the termination intent. */
function wakeTicketCleanup(): void {
  backgroundLoops?.wakeCleanup();
}

async function resolvePortainerRuntime(
  storage: Awaited<ReturnType<typeof openStorage>>,
  secrets: LocalSecretStore,
  plan: ProvisionPlan,
  controllerEpoch: number,
) {
  // Resource identity and network/storage meaning stay frozen. Transport keys
  // follow the current activated connection and Agent credentials on the exact
  // Node, so revoking an old key does not strand an accepted cleanup obligation.
  const row = await storage.get<
    Record<string, string | number | bigint | null>
  >(
    "SELECT r.id actual_revision_id,r.endpoint_ref,r.provider_endpoint_id,r.secret_version_ref,r.verified_runtime_identity_id,r.evidence_json,ri.native_id,n.config_json,(SELECT id FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AS effective_deny_id,(SELECT management_deny_rules_json FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1) AS effective_deny_rules FROM provider_connection_revisions r JOIN runtime_identities ri ON ri.id=r.verified_runtime_identity_id JOIN allocations a ON a.id=? AND a.runtime_identity_id=ri.id JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=ri.id JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.runtime_identity_id=ri.id WHERE r.id=pc.current_revision_id AND r.verified_runtime_identity_id=? AND ri.id=? AND n.backend_kind='portainer'",
    [
      plan.identity.allocationId,
      plan.identity.runtimeIdentityId,
      plan.identity.runtimeIdentityId,
    ],
  );
  if (
    !row ||
    typeof row.endpoint_ref !== "string" ||
    typeof row.provider_endpoint_id !== "string" ||
    typeof row.secret_version_ref !== "string" ||
    typeof row.native_id !== "string" ||
    typeof row.config_json !== "string"
  )
    throw new Error(
      "The operation's frozen Portainer connection revision or exact Node is unavailable",
    );
  const nodeConfig = plan.runtimeConfig;
  if (!nodeConfig)
    throw new Error(
      "The Portainer operation has no frozen Runtime Agent configuration",
    );
  const runtimeProfile = NodeRuntimeConfigSchema.parse({
    ...NodeRuntimeConfigSchema.parse(nodeConfig.runtimeProfile),
    runtimeAgent: NodeRuntimeConfigSchema.parse(
      JSON.parse(row.config_json).runtimeProfile,
    ).runtimeAgent,
  });
  if (
    typeof row.effective_deny_id !== "string" ||
    typeof row.effective_deny_rules !== "string"
  )
    throw new Error("Current platform management protection is unavailable");
  const effectiveProtection = NodeRuntimeConfigSchema.parse({
    ...runtimeProfile,
    managementDenyRevisionId: row.effective_deny_id,
    managementDenyRules: JSON.parse(row.effective_deny_rules),
  });
  if (plan.executionPhase !== "cleanup")
    for (const mount of plan.resolved.mounts)
      if (mount.secretVersionRef) await secrets.get(mount.secretVersionRef);
  const apiKey = await secrets.get(row.secret_version_ref);
  const agent = runtimeProfile.runtimeAgent;
  const network = runtimeClient(runtimeProfile, secrets);
  await storage.run(
    "UPDATE operations SET result_json=json_set(COALESCE(result_json,'{}'),'$.transportRevisionId',?) WHERE id=?",
    [row.actual_revision_id!, plan.identity.operationId],
  );
  return {
    endpointUrl: row.endpoint_ref,
    environmentId: row.provider_endpoint_id,
    apiKey,
    engineId: row.native_id,
    providerEvidence: JSON.parse(String(row.evidence_json)),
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
        runtimeAgentTransport(runtimeProfile, secrets, 30_000),
        action,
      ),
  };
}

/**
 * Sends a mount command under the current Controller installation identity.
 * @param target - Frozen original container subject.
 * @param digest - Registered immutable package.
 * @param operationId - Approved durable mount action identity.
 */
async function mountVsCodeOnPortainer(
  target: VsCodeRuntimeTarget,
  digest: string,
  operationId: string,
): Promise<void> {
  const installation = await installations.read();
  if (!secrets || !installation)
    throw new Error("Controller tool Runtime is unavailable");
  await attachPortainerToolPack(
    storage,
    secrets,
    installation.installationId,
    target,
    digest,
    operationId,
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
  await backgroundLoops?.close();
  await Promise.all(closeHyperVTransports.map((close) => close()));
  await storage.close().catch(() => undefined);
  throw error;
}
