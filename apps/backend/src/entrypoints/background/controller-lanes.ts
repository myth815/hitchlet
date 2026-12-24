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
  /** Reads native state without occupying the Ticket scheduling lane. */
  reconcileIntegrity?(): Promise<unknown>;
  reconcileLeaseIntents(): Promise<unknown>;
  /** Docker independent lane. Simulator controllers omit it. */
  reconcileCache?(): Promise<unknown>;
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

/** Runs bounded controller work independently so external I/O cannot stall lease decisions. */
export class ControllerBackgroundLoops {
  private observationTimer: NodeJS.Timeout | undefined;
  private reconcileTimer: NodeJS.Timeout | undefined;
  private leaseTimer: NodeJS.Timeout | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private cacheTimer: NodeJS.Timeout | undefined;
  private integrityTimer: NodeJS.Timeout | undefined;
  private readonly running = new Set<BackgroundKind>();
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
    if (this.options.reconcileIntegrity) this.launch("integrity");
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
    // The cache worker owns its per-Engine limit; ticks can advance other Engines.
    const serialized = kind !== "cache";
    if (this.stopped || (serialized && this.running.has(kind))) return;
    if (serialized) this.running.add(kind);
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
        if (serialized) this.running.delete(kind);
        this.tasks.delete(task);
      });
    this.tasks.add(task);
  }
}
