import type { RegistryArchiveQueue } from "@hitchlet/images";
import type { RegistryClosureProof } from "@hitchlet/contracts/internal";
import type {
  ArchivePlanningGroup,
  ArchiveQueueClaim,
  ArchiveQueueTarget,
  SQLiteCheckoutStorage,
} from "@hitchlet/sqlite/checkout-storage";

/** The configured archive owner chooses exact retained sources and authorized logical destinations. */
export type CheckoutArchivePlanner = (
  group: ArchivePlanningGroup,
) => Promise<readonly ArchiveQueueTarget[]>;

/** Durable group planning, per-replica lease renewal and recovery through the Storage repository. */
export class CheckoutArchiveQueue
  implements RegistryArchiveQueue<ArchiveQueueClaim>
{
  private readonly planning = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly now: () => number;
  private readonly claimMs: number;
  private readonly retryMs: number;
  private readonly stop?: AbortSignal;
  private readonly scope?: (
    group: ArchivePlanningGroup,
    work: () => Promise<void>,
  ) => Promise<void>;
  constructor(
    private readonly storage: SQLiteCheckoutStorage,
    private readonly plan: CheckoutArchivePlanner,
    options: {
      now?: () => number;
      claimMs?: number;
      retryMs?: number;
      stop?: AbortSignal;
      scope?: (
        group: ArchivePlanningGroup,
        work: () => Promise<void>,
      ) => Promise<void>;
    } = {},
  ) {
    this.now = options.now ?? Date.now;
    if (options.scope) this.scope = options.scope;
    this.claimMs = options.claimMs ?? 120_000;
    this.retryMs = options.retryMs ?? 5_000;
    if (
      !Number.isSafeInteger(this.claimMs) ||
      this.claimMs <= 0 ||
      !Number.isSafeInteger(this.retryMs) ||
      this.retryMs < 0
    )
      throw new Error("Invalid archive queue timing");
    if (options.stop) {
      this.stop = options.stop;
      this.stop.addEventListener("abort", () => this.close(), { once: true });
    }
  }
  /** A recovered all-proof group is settled before claiming another physical transfer. */
  public async claim(): Promise<ArchiveQueueClaim | undefined> {
    this.stop?.throwIfAborted();
    await this.storage.settleReadyArchiveQueue();
    let work = await this.storage.claimArchiveQueue(this.now(), this.claimMs);
    const attempted = new Set<string>();
    // Independent groups must advance even while one source is unavailable.
    // A group is attempted at most once per drain pass, including retryMs=0.
    while (!work) {
      this.stop?.throwIfAborted();
      const group = await this.storage.nextArchivePlanningGroup(
        new Date(this.now() - this.retryMs).toISOString(),
        [...this.planning, ...attempted],
      );
      if (!group) return undefined;
      const identity = JSON.stringify([group.ownerId, group.operationId]);
      if (this.planning.has(identity)) continue;
      attempted.add(identity);
      this.planning.add(identity);
      try {
        const work = async () => {
          const targets = await this.plan(group);
          this.stop?.throwIfAborted();
          await this.storage.bindArchiveQueue(
            group.ownerId,
            group.operationId,
            targets,
          );
        };
        if (this.scope) await this.scope(group, work);
        else await work();
      } catch {
        // No source/target proof means pending business, never archived.
        this.stop?.throwIfAborted();
        await this.storage.transition(
          group.ownerId,
          group.operationId,
          "partial",
          "archive_source_unconfirmed",
        );
      } finally {
        this.planning.delete(identity);
      }
      work = await this.storage.claimArchiveQueue(this.now(), this.claimMs);
    }
    if (work) this.keepClaim(work);
    return work;
  }
  public async complete(
    work: ArchiveQueueClaim,
    proof: RegistryClosureProof,
  ): Promise<void> {
    this.stopTimer(work);
    await this.storage.completeArchiveQueue(work, proof, this.now());
  }
  public async defer(work: ArchiveQueueClaim, _error: unknown): Promise<void> {
    this.stopTimer(work);
    await this.storage.deferArchiveQueue(work, this.now() + this.retryMs);
  }
  /** No in-memory lease can survive process teardown; durable expiration allows a successor. */
  public close(): void {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }
  private keepClaim(work: ArchiveQueueClaim): void {
    const timer = setInterval(
      () => {
        void this.storage
          .renewArchiveQueue(work, this.now(), this.claimMs)
          .then(
            (renewed) => {
              if (!renewed) this.stopTimer(work);
            },
            () => this.stopTimer(work),
          );
      },
      Math.max(1, Math.floor(this.claimMs / 3)),
    );
    timer.unref();
    this.timers.set(work.claimId, timer);
  }
  private stopTimer(work: ArchiveQueueClaim): void {
    const timer = this.timers.get(work.claimId);
    if (timer) clearInterval(timer);
    this.timers.delete(work.claimId);
  }
}
