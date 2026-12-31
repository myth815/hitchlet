type BackgroundKind =
  | "observation"
  | "reconcile"
  | "provision"
  | "cleanup"
  | "network"
  | "integrity"
  | "lease"
  | "cache";

type ControllerBackgroundOptions = Readonly<{
  refreshObservations(): Promise<unknown>;
  reconcile(): Promise<void | number>;
  /** When installed, the execution worker coalesces original operations across scans. */
  reconcileProvision?(): Promise<unknown>;
  /** Reconciles independent durable allocation-cleanup operations. */
  reconcileCleanup?(): Promise<unknown>;
  /** Remote settlement is durable and must never join allocation recovery or queue duplicate passes. */
  reconcileNetworks?(): Promise<unknown>;
  /** Reads native state without occupying the Ticket scheduling lane. */
  reconcileIntegrity?(): Promise<unknown>;
  reconcileLeaseIntents(): Promise<unknown>;
  /** Docker independent lane. Simulator controllers omit it. */
  reconcileCache?(): Promise<unknown>;
  onLeaseSuccess(): void;
  onReconcileSuccess(): void;
  onCleanupSuccess?(): void;
  onProvisionSuccess?(): void;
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
  private readonly running = new Map<
    BackgroundKind,
    { active: number; failed: boolean }
  >();
  private provisionEnabled = false;
  private readonly pendingWake = new Set<"reconcile" | "lease">();
  private stopped = false;
  private closePromise: Promise<void> | undefined;
  private readonly tasks = new Set<Promise<void>>();

  constructor(private readonly options: ControllerBackgroundOptions) {}

  /** Wakes Ticket placement after a committed application or return. */
  wakeReconcile(): void {
    this.wakeSerial("reconcile");
  }

  /** The first durable placement can begin I/O while admission continues draining the queue. */
  wakeProvision(): void {
    if (!this.options.reconcileProvision || this.stopped) return;
    this.provisionEnabled = true;
    // The execution worker already deduplicates operations and limits each Engine.
    // A slow provider call must not hide a newly committed reservation from the worker.
    this.launch("provision", true);
  }

  /** Schedules acceptance for verified provisioning. */
  wakeLease(): void {
    this.wakeSerial("lease");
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
    if (this.options.reconcileNetworks) this.launch("network");
    if (this.options.reconcileCache) this.launch("cache");
    if (this.options.reconcileIntegrity) this.launch("integrity");
    this.observationTimer = setInterval(
      () => this.launch("observation"),
      observationInterval,
    );
    this.reconcileTimer = setInterval(() => {
      this.launch("reconcile");
      if (this.options.reconcileNetworks) this.launch("network");
      if (this.provisionEnabled) this.launch("provision", true);
    }, reconcileInterval);
    this.leaseTimer = setInterval(() => this.launch("lease"), leaseInterval);
    if (this.options.reconcileCleanup) {
      this.cleanupTimer = setInterval(
        () => this.launch("cleanup", true),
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
        () => this.launch("integrity", true),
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

  private wakeSerial(kind: "reconcile" | "lease"): void {
    if (this.stopped) return;
    if (this.running.has(kind)) this.pendingWake.add(kind);
    else this.launch(kind);
  }

  private launch(kind: BackgroundKind, periodicRescan = false): void {
    const inFlight = this.running.get(kind);
    const canRescan =
      kind === "cache" ||
      (periodicRescan &&
        this.options.reconcileProvision !== undefined &&
        (kind === "provision" || kind === "cleanup" || kind === "integrity"));
    if (this.stopped || (inFlight && !canRescan)) return;
    const group = inFlight ?? { active: 0, failed: false };
    group.active++;
    this.running.set(kind, group);
    const task = Promise.resolve()
      .then(() => {
        if (kind === "observation") return this.options.refreshObservations();
        if (kind === "reconcile") return this.options.reconcile();
        if (kind === "provision") return this.options.reconcileProvision?.();
        if (kind === "cleanup") return this.options.reconcileCleanup?.();
        if (kind === "network") return this.options.reconcileNetworks?.();
        if (kind === "integrity") return this.options.reconcileIntegrity?.();
        if (kind === "lease") return this.options.reconcileLeaseIntents();
        return this.options.reconcileCache?.();
      })
      .then((changed) => {
        if (
          !this.stopped &&
          kind === "reconcile" &&
          this.options.reconcileProvision &&
          (!this.provisionEnabled ||
            (typeof changed === "number" && changed > 0))
        ) {
          this.wakeProvision();
        }
      })
      .catch((error: unknown) => {
        group.failed = true;
        this.options.onFailure(kind, error);
      })
      .finally(() => {
        this.tasks.delete(task);
        if (--group.active > 0) return;
        this.running.delete(kind);
        if (
          (kind === "reconcile" || kind === "lease") &&
          this.pendingWake.delete(kind)
        )
          this.launch(kind);
        if (this.stopped || group.failed) return;
        try {
          if (kind === "reconcile") this.options.onReconcileSuccess();
          else if (kind === "provision") this.options.onProvisionSuccess?.();
          else if (kind === "cleanup") this.options.onCleanupSuccess?.();
          else if (kind === "lease") this.options.onLeaseSuccess();
        } catch (error: unknown) {
          this.options.onFailure(kind, error);
        }
      });
    this.tasks.add(task);
  }
}
