import { statfs } from "node:fs/promises";
import {
  LocalMaintenanceStore,
  type FilesystemSpaceProbe,
} from "@hitchlet/sqlite/maintenance";
import { pruneHistory } from "@hitchlet/sqlite/maintenance";
import { StorageError } from "@hitchlet/sqlite";
import type { Storage } from "@hitchlet/sqlite";
import { MaintenanceCoordinator } from "@hitchlet/maintenance";
export { admissionOpen } from "@hitchlet/sqlite/maintenance";

/** Schedules operational work through the local SQLite/filesystem adapter. */
export class MaintenanceService {
  private readonly store: LocalMaintenanceStore;
  private readonly coordinator: MaintenanceCoordinator;
  constructor(
    private readonly db: Storage,
    dataDir: string,
    limits = { lowWaterMiB: 1024, reserveMiB: 128 },
    private readonly now = Date.now,
    space: FilesystemSpaceProbe = statfs,
    retention = { dailyCopies: 7, weeklyCopies: 4 },
  ) {
    this.store = new LocalMaintenanceStore(
      db,
      dataDir,
      limits,
      now,
      space,
      retention,
    );
    this.coordinator = new MaintenanceCoordinator(
      this.store,
      (now) => pruneHistory(this.db, now),
      this.now,
      () =>
        new StorageError(
          "STORAGE_MAINTENANCE",
          "Backup requires healthy local storage",
        ),
    );
  }
  diagnostics() {
    return this.store.diagnostics();
  }
  health() {
    return this.store.health();
  }
  sampleDisk() {
    return this.store.sampleDisk();
  }
  noteWriteFailure() {
    return this.store.noteWriteFailure();
  }
  pause(reason: string, actor?: string, requestId?: string) {
    return this.store.pause(reason, actor, requestId);
  }
  resume(reason: string, actor?: string, requestId?: string) {
    return this.store.resume(reason, actor, requestId);
  }
  backups() {
    return this.store.backups();
  }
  async backup(key?: string, actor?: string, requestId?: string) {
    return this.coordinator.backup(key, actor, requestId);
  }
  retainBackups() {
    return this.store.retainBackups();
  }
  async maintain() {
    return this.coordinator.maintain();
  }
}
