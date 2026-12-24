import { StorageError, type Storage } from "@hitchlet/sqlite";
import {
  LocalMaintenanceStore,
  pruneHistory,
  type FilesystemSpaceProbe,
} from "@hitchlet/sqlite/maintenance";
import { MaintenanceService } from "../../workflows/maintain-controller/maintenance.js";

/** Selects the local backup and history stores, including disk admission failure mapping. */
export function createMaintenanceService(
  storage: Storage,
  dataDir: string,
  limits?: { lowWaterMiB: number; reserveMiB: number },
  now: () => number = Date.now,
  space?: FilesystemSpaceProbe,
  retention?: { dailyCopies: number; weeklyCopies: number },
): MaintenanceService {
  const local = new LocalMaintenanceStore(
    storage,
    dataDir,
    limits,
    now,
    space,
    retention,
  );
  return new MaintenanceService(
    local,
    (at) => pruneHistory(storage, at),
    now,
    () =>
      new StorageError(
        "STORAGE_MAINTENANCE",
        "Backup requires healthy local storage",
      ),
  );
}
