import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type {
  LeaseMonitoringSettings,
  RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import {
  SQLiteLeaseMonitoring,
  type LeaseProfileRow,
} from "@hitchlet/sqlite/lease-monitoring";
import { SQLiteToolActivationStore } from "@hitchlet/sqlite/tooling";
import { ObservationWorkers } from "../../entrypoints/background/observation-workers.js";

/** Coordinates the Lease preference and the existing Runtime tool session. */
export class LeaseMonitoringService {
  private readonly workers = new ObservationWorkers(4);
  private readonly loop: NodeJS.Timeout;
  private pending: Promise<void> | undefined;
  private closed = false;
  private lastPrunedAt = 0;

  public constructor(
    private readonly store: SQLiteLeaseMonitoring,
    private readonly tools: SQLiteToolActivationStore,
    private readonly access: LeaseAccessReadPort,
    private readonly exchange: (
      row: LeaseProfileRow,
      enabled: boolean,
    ) => Promise<RuntimeLeaseProfileReceipt>,
    private readonly onFailure: (error: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.loop = setInterval(() => this.wake(), 1_000);
    this.loop.unref();
    this.wake();
  }

  public view(ticketId: string, owner?: string) {
    return this.store.view(ticketId, owner);
  }

  public history(
    ticketId: string,
    owner: string | undefined,
    since: number,
    until: number,
  ) {
    return this.store.history(ticketId, owner, since, until);
  }

  public async configure(
    ticketId: string,
    owner: string,
    settings: LeaseMonitoringSettings,
  ) {
    const lease = await this.access.readLeaseAccessContext(ticketId, owner);
    if (!lease) {
      const existing = await this.view(ticketId, owner);
      if (!settings.enabled && !existing.enabled) return existing;
      throw notFound();
    }
    const generation = lease.facts.generation;
    if (
      settings.enabled &&
      (lease.executionMode !== "docker" || generation === null)
    )
      throw conflict("tool_pack_unsupported");
    const target =
      settings.enabled && generation !== null
        ? await this.tools.readTarget({
            consumerId: owner,
            ticketId,
            leaseId: lease.leaseId,
            generation,
          })
        : undefined;
    const result = await this.store.configure(
      ticketId,
      owner,
      lease.leaseId,
      target,
      settings,
      this.now(),
    );
    this.wake();
    return result;
  }

  public async close(): Promise<void> {
    clearInterval(this.loop);
    this.closed = true;
    await this.pending;
    await this.workers.close();
  }

  private wake(): void {
    if (this.closed || this.pending) return;
    this.pending = this.reconcile()
      .catch(this.onFailure)
      .finally(() => {
        this.pending = undefined;
      });
  }

  private async reconcile(): Promise<void> {
    const rows = await this.store.dueProfiles();
    const results = await Promise.allSettled(
      rows.map((row) => this.refresh(row)),
    );
    const now = this.now();
    if (now - this.lastPrunedAt >= 60_000) {
      await this.store.prune(now);
      this.lastPrunedAt = now;
    }
    for (const result of results)
      if (result.status === "rejected") this.onFailure(result.reason);
  }

  private async refresh(row: LeaseProfileRow): Promise<void> {
    const enabled = row.enabled === 1 && row.live === 1;
    let receipt: RuntimeLeaseProfileReceipt;
    try {
      receipt = await this.workers.run(() => this.exchange(row, enabled));
    } catch {
      receipt = { state: enabled ? "disconnected" : "stopping", samples: [] };
    }
    await this.store.recordResult(row, receipt, this.now());
  }
}
