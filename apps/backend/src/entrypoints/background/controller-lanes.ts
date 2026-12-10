import type { BackendOperationWorker } from "../../workflows/provision-environment/operation-coordination.js";
import type { ConsumerTicketLifecycle } from "../../bootstrap/tickets/consumer-ticket-lifecycle.js";
import type { LeaseService } from "../../bootstrap/tickets/leases.js";
import type { TicketService } from "../../bootstrap/tickets/tickets.js";
import type { AdminService } from "../../workflows/manage-platform/inventory-admin.js";

type BackgroundKind =
  | "observation"
  | "reconcile"
  | "cleanup"
  | "integrity"
  | "lease"
  | "cache";

type ControllerBackgroundOptions = Readonly<{
  refreshObservations(): Promise<unknown>;
  reconcile(): Promise<void>;
  /** One independent durable allocation-cleanup operation at a time. */
  reconcileCleanup?(): Promise<unknown>;
  reconcileLeaseIntents(): Promise<unknown>;
  /** Docker independent lane. Simulator controllers omit it. */
  reconcileCache?(): Promise<unknown>;
  reconcileIntegrity?(): Promise<unknown>;
  onLeaseSuccess(): void;
  onReconcileSuccess(): void;
  onCleanupSuccess?(): void;
  onFailure(kind: BackgroundKind, error: unknown): void;
  observationIntervalMs?: number;
  reconcileIntervalMs?: number;
  leaseIntervalMs?: number;
  cacheIntervalMs?: number;
  cleanupIntervalMs?: number;
}>;

/**
 * Reconciles existing operations, reserves waiting Tickets and executes their new operations.
 * @param worker - Existing operation reconciliation and the independent image retry pass.
 * @param tickets - Ticket placement through its public application port.
 * @param onValidationFailure - Reports image retry failures without failing Ticket scheduling.
 * @returns Completion of this scheduling pass.
 */
export async function reconcileTicketScheduling(
  worker: Pick<
    BackendOperationWorker,
    "reconcileScheduledWork" | "reconcileOperations"
  >,
  tickets: Pick<TicketService, "reserveNext">,
  onValidationFailure?: (error: unknown) => void,
): Promise<void> {
  await worker.reconcileScheduledWork(onValidationFailure);
  for (let index: number = 0; index < 32; index += 1) {
    if (!(await tickets.reserveNext())) break;
  }
  await worker.reconcileOperations();
}

/**
 * Runs the durable lease passes in order, independently of external operation I/O.
 * @param leases - Reconciles pending renewal decisions.
 * @param worker - Reconciles Ticket expiry.
 * @param automatic - Reconciles automatic lease acceptance and renewal when configured.
 * @returns Resolves after all configured passes finish successfully.
 * @throws The original failure or an aggregate of failures, reported after all passes.
 */
export async function reconcileLeaseAndExpiryIntents(
  leases: Pick<LeaseService, "reconcilePending">,
  worker: Pick<BackendOperationWorker, "reconcileExpiries">,
  automatic?: Pick<ConsumerTicketLifecycle, "reconcile">,
): Promise<void> {
  await runOrderedPasses(
    [
      () => automatic?.reconcile(),
      () => leases.reconcilePending(),
      () => worker.reconcileExpiries(),
    ],
    "Lease and expiry reconciliation failed",
  );
}

/**
 * Refreshes configured providers and runtime disk facts in the existing order.
 * @param admin - Inventory refresh entry points.
 * @param observeDisks - Docker runtime disk observation pass.
 * @param includeNative - Whether to refresh Tart and Hyper-V as well.
 * @returns Completion after every configured observation pass.
 * @throws The original failure or an aggregate if multiple passes fail.
 */
export async function refreshProviderObservations(
  admin: Pick<
    AdminService,
    | "refreshDockerObservations"
    | "refreshTartObservations"
    | "refreshHyperVObservations"
  >,
  observeDisks: () => Promise<unknown>,
  includeNative: boolean,
): Promise<void> {
  const passes: (() => Promise<unknown>)[] = [
    () => admin.refreshDockerObservations(),
  ];
  if (includeNative) {
    passes.push(
      () => admin.refreshTartObservations(),
      () => admin.refreshHyperVObservations(),
    );
  }
  passes.push(observeDisks);
  await runOrderedPasses(passes, "Provider observation refresh failed");
}

/**
 * Runs independent work in order and reports failures once all passes complete.
 * @param passes - Configured actions in their execution order.
 * @param failureMessage - Description used when multiple passes fail.
 * @returns Completion after all passes settle.
 * @throws The original failure or an aggregate of failures in execution order.
 */
async function runOrderedPasses(
  passes: readonly (() => Promise<unknown> | undefined)[],
  failureMessage: string,
): Promise<void> {
  const failures: unknown[] = [];
  for (const pass of passes) {
    try {
      await pass();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, failureMessage);
  }
}

/** Runs bounded controller work independently so external I/O cannot stall lease decisions. */
export class ControllerBackgroundLoops {
  private observationTimer: NodeJS.Timeout | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private leaseTimer: NodeJS.Timeout | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private cacheTimer: NodeJS.Timeout | undefined;
  private integrityTimer: NodeJS.Timeout | undefined;
  private observationRunning = false;
  private reconcileRunning = false;
  private leaseRunning = false;
  private cleanupRunning = false;
  private integrityRunning = false;
  private stopped = false;
  private closePromise: Promise<void> | undefined;
  private readonly tasks = new Set<Promise<void>>();

  constructor(private readonly options: ControllerBackgroundOptions) {}

  /** Schedules accepted work on the existing provisioning lane. */
  wakeReconcile(): void {
    this.launch("reconcile");
  }

  /** Schedules acceptance for verified provisioning. */
  wakeLease(): void {
    this.launch("lease");
  }

  /** Schedules committed termination on the dedicated cleanup lane when present. */
  wakeCleanup(): void {
    this.launch(this.options.reconcileCleanup ? "cleanup" : "reconcile");
  }

  start(): void {
    if (this.stopped || this.observationTimer || this.reconcileTimer) return;
    const observationInterval = this.options.observationIntervalMs ?? 10_000;
    const reconcileInterval = this.options.reconcileIntervalMs ?? 2_000;
    const leaseInterval = this.options.leaseIntervalMs ?? 1_000;
    this.launch("observation");
    this.launch("reconcile");
    this.launch("lease");
    if (this.options.reconcileCleanup) this.launch("cleanup");
    if (this.options.reconcileCache) this.launch("cache");
    if (this.options.reconcileIntegrity) this.launch("integrity");
    this.observationTimer = setInterval(
      () => this.launch("observation"),
      observationInterval,
    );
    this.reconcileTimer = setInterval(
      () => this.launch("reconcile"),
      reconcileInterval,
    );
    this.leaseTimer = setInterval(() => this.launch("lease"), leaseInterval);
    if (this.options.reconcileCleanup) {
      this.cleanupTimer = setInterval(
        () => this.launch("cleanup"),
        this.options.cleanupIntervalMs ?? reconcileInterval,
      );
      this.cleanupTimer.unref();
    }
    if (this.options.reconcileCache) {
      const cacheInterval = this.options.cacheIntervalMs ?? 2_000;
      this.cacheTimer = setInterval(() => this.launch("cache"), cacheInterval);
      this.cacheTimer.unref();
    }
    if (this.options.reconcileIntegrity) {
      this.integrityTimer = setInterval(
        () => this.launch("integrity"),
        reconcileInterval,
      );
      this.integrityTimer.unref();
    }
    this.observationTimer.unref();
    this.reconcileTimer.unref();
    this.leaseTimer.unref();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopped = true;
    if (this.observationTimer) clearInterval(this.observationTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    if (this.cacheTimer) clearInterval(this.cacheTimer);
    if (this.integrityTimer) clearInterval(this.integrityTimer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.closePromise = Promise.allSettled([...this.tasks]).then(
      () => undefined,
    );
    return this.closePromise;
  }

  private launch(kind: BackgroundKind): void {
    if (this.stopped) return;
    if (kind === "observation") {
      if (this.observationRunning) return;
      this.observationRunning = true;
    } else if (kind === "reconcile") {
      if (this.reconcileRunning) return;
      this.reconcileRunning = true;
    } else if (kind === "cleanup") {
      if (this.cleanupRunning) return;
      this.cleanupRunning = true;
    } else if (kind === "lease") {
      if (this.leaseRunning) return;
      this.leaseRunning = true;
    } else if (kind === "integrity") {
      if (this.integrityRunning) return;
      this.integrityRunning = true;
    }
    // Cache claims are guarded by the worker during selection. An unrelated
    // Engine may be admitted while tasks from an earlier tick are still active.
    const task = Promise.resolve()
      .then(() => {
        if (kind === "observation") return this.options.refreshObservations();
        if (kind === "reconcile") return this.options.reconcile();
        if (kind === "cleanup") return this.options.reconcileCleanup?.();
        if (kind === "integrity") return this.options.reconcileIntegrity?.();
        if (kind === "lease") return this.options.reconcileLeaseIntents();
        return this.options.reconcileCache?.();
      })
      .then(() => {
        if (this.stopped) return;
        if (kind === "reconcile") this.options.onReconcileSuccess();
        else if (kind === "cleanup") this.options.onCleanupSuccess?.();
        else if (kind === "lease") this.options.onLeaseSuccess();
      })
      .catch((error: unknown) => this.options.onFailure(kind, error))
      .finally(() => {
        if (kind === "observation") this.observationRunning = false;
        else if (kind === "reconcile") this.reconcileRunning = false;
        else if (kind === "cleanup") this.cleanupRunning = false;
        else if (kind === "lease") this.leaseRunning = false;
        else if (kind === "integrity") this.integrityRunning = false;
        this.tasks.delete(task);
      });
    this.tasks.add(task);
  }
}
