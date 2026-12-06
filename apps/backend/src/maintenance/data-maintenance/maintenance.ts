import { statfs } from "node:fs/promises";
import { LocalMaintenanceStore } from "../storage/maintenance-store.js";
import { pruneHistory } from "../storage/history-retention.js";
import { StorageError } from "../../persistence/index.js";
import type { Storage } from "../../persistence/index.js";
import { MaintenanceCoordinator } from "@hitchlet/maintenance";
export { admissionOpen } from "../storage/maintenance-store.js";

/** Schedules operational work through the local SQLite/filesystem adapter. */
export class MaintenanceService {
  private readonly store: LocalMaintenanceStore;
  private readonly coordinator: MaintenanceCoordinator;
  constructor(
    private readonly db: Storage,
    dataDir: string,
    limits = { lowWaterMiB: 1024, reserveMiB: 128 },
    private readonly now = Date.now,
    space = statfs,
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
  credentials(consumerId?: string) {
    return this.store.credentials(consumerId);
  }
  rotateCredential(
    consumerId: string,
    credentialId: string,
    actor = consumerId,
    requestId?: string,
  ) {
    return this.store.rotateCredential(
      consumerId,
      credentialId,
      actor,
      requestId,
    );
  }
  async maintain() {
    return this.coordinator.maintain();
  }
}
