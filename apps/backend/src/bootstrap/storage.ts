import { openStorage, type Storage } from "@hitchlet/sqlite";
import type { FastifyBaseLogger } from "fastify";
import {
  initializeAdminLedger,
  initializeSimulatorLedger,
} from "@hitchlet/sqlite/administration";
import { createHttpApp } from "../entrypoints/http/app.js";
import type { Config } from "./config.js";
import type {
  ControllerOptions,
  ReportControllerEvent,
} from "./controller-options.js";
import { registerControllerRoutes } from "./app.js";
import { sqliteApplication } from "./sqlite/application.js";
import { sqliteController } from "./sqlite/serving.js";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import type { ControllerServices } from "./controller-services.js";
import { classifyStorageFailure } from "./sqlite/failure.js";

/** Selects the serving and offline ledger for this build. */
export const openControllerStorage = openStorage;

/** Runs a single offline installation against the same ledger selected for serving. */
async function initialize<T>(
  dataDir: string,
  seed: (storage: Storage) => Promise<T>,
): Promise<T> {
  const storage = await openControllerStorage(dataDir);
  try {
    return await seed(storage);
  } finally {
    await storage.close();
  }
}

/** Creates the first administrator Consumer on an empty installation. */
export function initializeAdmin(dataDir: string) {
  return initialize(dataDir, initializeAdminLedger);
}

/** Seeds an isolated simulator installation. */
export function initializeSimulator(dataDir: string) {
  return initialize(dataDir, initializeSimulatorLedger);
}

/**
 * Registers application services on the HTTP shell using the selected storage.
 * @param config - Controller configuration.
 * @param options - Runtime integration supplied by the server or an isolated test.
 * @returns A Controller with routes for the selected installation.
 */
export function buildApp(
  config: Config,
  options: ControllerOptions & {
    storage: Storage;
    devices?: ControllerServices["devices"];
  },
) {
  const { storage, ...effects } = options;
  let log: FastifyBaseLogger | undefined;
  const reportEvent: ReportControllerEvent =
    options.reportEvent ?? ((event) => log?.info(event, event.event));
  const services = sqliteApplication(storage, config, {
    ...effects,
    reportEvent,
  });
  return createHttpApp(config, {
    logStream: options.logStream,
    recoveryState: options.recoveryState,
    classifyFailure: classifyStorageFailure,
    register(app) {
      log = app.log;
      registerControllerRoutes(app, config, services);
    },
  });
}

export { offlineRecovery } from "./sqlite/offline-recovery.js";

/** Opens the one serving ledger and constructs its grouped application capabilities. */
export async function openController(
  config: Config,
  events: TicketLifecycleEvents,
) {
  const storage = await openControllerStorage(config.DATA_DIR);
  try {
    return await sqliteController(storage, config, events, buildApp);
  } catch (error) {
    await storage.close();
    throw error;
  }
}
