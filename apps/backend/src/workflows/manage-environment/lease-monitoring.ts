import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type {
  LeaseMonitoringSettings,
  RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import type {
  SQLiteLeaseMonitoring,
  LeaseProfileRow,
  ProfileTarget,
} from "@hitchlet/sqlite/lease-monitoring";
import type { ResolveToolPackAtRuntime } from "@hitchlet/tooling";
import { ObservationWorkers } from "../../entrypoints/background/observation-workers.js";

/** Coordinates the Lease preference and the existing Runtime tool session. */
export class LeaseMonitoringService {
  private readonly workers = new ObservationWorkers(4);
  private readonly loop: NodeJS.Timeout;
  private pending: Promise<void> | undefined;
  private readonly leasePolls = new Map<
    string,
    { runtime: string; renewal: boolean; done: Promise<void> }
  >();
  private queued: LeaseProfileRow[] = [];
  private establishedRuntimes = new Set<string>();
  private readonly dispatchOrder = new Map<string, number>();
  private nextDispatch = 0;
  private readonly frozenSupport = new Map<string, Promise<boolean>>();
  private closed = false;
  private lastPrunedAt = 0;

  public constructor(
    private readonly store: Pick<
      SQLiteLeaseMonitoring,
      | "view"
      | "history"
      | "profileTarget"
      | "configure"
      | "dueProfiles"
      | "recordResult"
      | "prune"
    >,
    private readonly resolve: ResolveToolPackAtRuntime,
    private readonly access: LeaseAccessReadPort,
    private readonly exchange: (
      row: LeaseProfileRow,
      enabled: boolean,
      terminalAck?: string,
    ) => Promise<RuntimeLeaseProfileReceipt>,
    private readonly onFailure: (error: unknown) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.loop = setInterval(() => this.wake(), 1_000);
    this.loop.unref();
    this.wake();
  }

  public async view(ticketId: string, owner?: string) {
    const state = await this.store.view(ticketId, owner);
    if (!state.available) return state;
    const target = await this.store.profileTarget(ticketId, owner);
    const available = target
      ? await this.supports(target).catch(() => false)
      : false;
    return { ...state, available };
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
    const target = settings.enabled
      ? await this.store.profileTarget(ticketId, owner)
      : undefined;
    if (
      settings.enabled &&
      (!target ||
        target.leaseId !== lease.leaseId ||
        !(await this.supports(target)))
    )
      throw conflict("tool_pack_unsupported");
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

  private supports(
    target: ProfileTarget & { leaseId: string },
  ): Promise<boolean> {
    const key = `${target.allocationId}/${target.generation}/${target.containerId}`;
    const cached = this.frozenSupport.get(key);
    if (cached) return cached;
    if (this.frozenSupport.size >= 512) {
      const oldest = this.frozenSupport.keys().next();
      if (!oldest.done) this.frozenSupport.delete(oldest.value);
    }
    const read = this.resolve(target, "profile", async () => {})
      .then((result) => result.managed && result.digest !== null)
      .catch((error: unknown) => {
        if (this.frozenSupport.get(key) === read)
          this.frozenSupport.delete(key);
        throw error;
      });
    this.frozenSupport.set(key, read);
    return read;
  }

  public async close(): Promise<void> {
    clearInterval(this.loop);
    this.closed = true;
    await this.pending;
    await Promise.allSettled(
      Array.from(this.leasePolls.values(), (poll) => poll.done),
    );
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
    const due = await this.store.dueProfiles();
    const eligible = new Set(due.map((row) => row.leaseId));
    this.establishedRuntimes = new Set(
      due
        .filter((row) => this.isRenewal(row))
        .map((row) => row.runtimeIdentityId),
    );
    for (const leaseId of this.dispatchOrder.keys()) {
      if (!eligible.has(leaseId)) this.dispatchOrder.delete(leaseId);
    }
    this.queued = due
      .filter((row) => !this.leasePolls.has(row.leaseId))
      .sort(
        (a, b) =>
          (this.dispatchOrder.get(a.leaseId) ?? 0) -
          (this.dispatchOrder.get(b.leaseId) ?? 0),
      );
    this.dispatch();
    const now = this.now();
    if (now - this.lastPrunedAt >= 60_000) {
      await this.store.prune(now);
      this.lastPrunedAt = now;
    }
  }

  private dispatch(): void {
    if (this.closed) return;
    const occupied = new Map<string, number>();
    const lifecycleByRuntime = new Map<string, number>();
    let lifecycleSlots = 0;
    for (const { runtime, renewal } of this.leasePolls.values()) {
      occupied.set(runtime, (occupied.get(runtime) ?? 0) + 1);
      if (!renewal) {
        lifecycleSlots++;
        lifecycleByRuntime.set(
          runtime,
          (lifecycleByRuntime.get(runtime) ?? 0) + 1,
        );
      }
    }

    while (this.leasePolls.size < this.workers.capacity) {
      const next = this.queued.findIndex((row) => {
        const runtime = row.runtimeIdentityId;
        if ((occupied.get(runtime) ?? 0) >= 2) return false;
        if (this.isRenewal(row)) return true;
        // A cold start must leave room to renew an existing collector on its Runtime.
        return (
          lifecycleSlots < this.workers.capacity - 1 &&
          (!this.establishedRuntimes.has(runtime) ||
            !lifecycleByRuntime.has(runtime))
        );
      });
      if (next === -1) break;
      const row = this.queued.splice(next, 1)[0]!;
      const { leaseId, runtimeIdentityId: runtime } = row;
      const renewal = this.isRenewal(row);
      if (!renewal) {
        lifecycleSlots++;
        lifecycleByRuntime.set(
          runtime,
          (lifecycleByRuntime.get(runtime) ?? 0) + 1,
        );
      }
      occupied.set(runtime, (occupied.get(runtime) ?? 0) + 1);
      this.dispatchOrder.set(leaseId, ++this.nextDispatch);
      const done = this.workers
        .run(() => this.pollLease(leaseId, runtime, renewal))
        .catch(this.onFailure)
        .finally(() => {
          this.leasePolls.delete(leaseId);
          this.dispatch();
        });
      this.leasePolls.set(leaseId, { runtime, renewal, done });
    }
  }

  private isRenewal(row: LeaseProfileRow): boolean {
    return row.enabled === 1 && row.live === 1 && row.state === "running";
  }

  private async pollLease(
    leaseId: string,
    runtime: string,
    renewal: boolean,
  ): Promise<void> {
    // Recheck the preference and generation after waiting for a worker slot.
    const [current] = await this.store.dueProfiles(leaseId);
    if (
      !this.closed &&
      current?.runtimeIdentityId === runtime &&
      (!renewal || this.isRenewal(current))
    )
      await this.refresh(current);
  }

  private async refresh(row: LeaseProfileRow): Promise<void> {
    const enabled = row.enabled === 1 && row.live === 1;
    let receipt: RuntimeLeaseProfileReceipt;
    try {
      receipt = await this.exchange(row, enabled);
    } catch {
      // A failed exchange cannot prove that persisted terminal evidence is gone.
      await this.store.recordResult(
        row,
        { state: enabled ? "disconnected" : "stopping", samples: [] },
        this.now(),
        true,
      );
      return;
    }
    await this.store.recordResult(row, receipt, this.now());
    if (enabled && receipt.state === "running")
      this.establishedRuntimes.add(row.runtimeIdentityId);
    if (receipt.terminalId)
      await this.exchange(row, false, receipt.terminalId).catch(this.onFailure);
  }
}
