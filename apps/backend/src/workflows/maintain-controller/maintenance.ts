import type { BackupView, SystemHealth } from "@hitchlet/contracts/admin";
import {
  MaintenanceAdmissionError,
  MaintenanceCoordinator,
  type MaintenanceDiagnostics,
  type MaintenanceStore,
  type PruneMaintenanceHistory,
} from "@hitchlet/maintenance";

/** Schedules operational work through injected maintenance persistence ports. */
export class MaintenanceService {
  private readonly coordinator: MaintenanceCoordinator;
  constructor(
    private readonly store: MaintenanceStore,
    pruneHistory: PruneMaintenanceHistory,
    now: () => number = Date.now,
    rejectBackup: () => Error = () =>
      new MaintenanceAdmissionError("Backup requires healthy local storage"),
  ) {
    this.coordinator = new MaintenanceCoordinator(
      this.store,
      pruneHistory,
      now,
      rejectBackup,
    );
  }
  diagnostics(): Promise<MaintenanceDiagnostics> {
    return this.store.diagnostics();
  }
  health(): Promise<SystemHealth> {
    return this.store.health();
  }
  sampleDisk(): Promise<SystemHealth> {
    return this.store.sampleDisk();
  }
  noteWriteFailure(): Promise<void> {
    return this.store.noteWriteFailure();
  }
  pause(
    reason: string,
    actor?: string,
    requestId?: string,
  ): Promise<SystemHealth> {
    return this.store.pause(reason, actor, requestId);
  }
  resume(
    reason: string,
    actor?: string,
    requestId?: string,
  ): Promise<SystemHealth> {
    return this.store.resume(reason, actor, requestId);
  }
  backups(): Promise<readonly BackupView[]> {
    return this.store.backups();
  }
  backup(
    key?: string,
    actor?: string,
    requestId?: string,
  ): Promise<BackupView> {
    return this.coordinator.backup(key, actor, requestId);
  }
  retainBackups(): Promise<unknown> {
    return this.store.retainBackups();
  }
  maintain(): Promise<void> {
    return this.coordinator.maintain();
  }
}
