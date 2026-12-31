import type { ExecutionPort } from "@hitchlet/execution-contract";
import type { StorageReleaseAuthority } from "@hitchlet/resources/checkout-storage";
import type { Storage } from "@hitchlet/sqlite";
import {
  SQLiteCheckoutStorage,
  type StorageReclaimPort,
  type StorageReclaimGrant,
  type StorageReclaimOutcome,
  type RegistryReclaimPort,
} from "@hitchlet/sqlite/checkout-storage";

type ReclaimProvider = ExecutionPort & {
  reclaimStorageReplica(
    grant: StorageReclaimGrant,
  ): Promise<StorageReclaimOutcome>;
};
function hasReclaim(
  provider: ExecutionPort | undefined,
): provider is ReclaimProvider {
  return (
    !!provider &&
    "reclaimStorageReplica" in provider &&
    typeof provider.reclaimStorageReplica === "function"
  );
}

/** Durable Storage-owned cleanup is independent of the consumer's old returned lease. */
export class CheckoutReclaimCoordinator implements StorageReclaimPort {
  private readonly storage: SQLiteCheckoutStorage;
  private providers: Readonly<Record<string, ExecutionPort | undefined>> = {};
  private registry: RegistryReclaimPort | undefined;
  private stagedDependencies: (() => Promise<void>) | undefined;
  bindStagedDependencies(run: () => Promise<void>): void {
    this.stagedDependencies = run;
    this.wake();
  }
  private running: Promise<void> | undefined;
  private requested = false;
  private closed = false;
  constructor(
    private readonly db: Storage,
    private readonly onFailure: (error: unknown) => void = () => {},
  ) {
    this.storage = new SQLiteCheckoutStorage(db);
  }
  bindProviders(
    providers: Readonly<Record<string, ExecutionPort | undefined>>,
  ): void {
    this.providers = providers;
    this.wake();
  }
  bindRegistry(registry: RegistryReclaimPort): void {
    this.registry = registry;
    this.wake();
  }
  async verifyReleased(
    ownerId: string,
    origin: StorageReleaseAuthority,
  ): Promise<boolean> {
    const f = origin.saveFence;
    return !!(await this.db.get(
      `SELECT 1 FROM checkout_storage_return_confirmations c JOIN checkout_storage_operations s
        ON s.owner_id=c.owner_id AND s.id=c.save_operation_id JOIN installations i ON i.singleton=1
        WHERE c.owner_id=? AND c.save_operation_id=? AND c.released_at_ms IS NOT NULL AND s.state='completed'
          AND json_extract(s.plan_json,'$.fence.ticketId')=? AND json_extract(s.plan_json,'$.fence.leaseId')=?
          AND json_extract(s.plan_json,'$.fence.allocationId')=? AND json_extract(s.plan_json,'$.fence.generation')=?
          AND json_extract(s.plan_json,'$.fence.controlVersion')=? AND i.installation_id=?`,
      [
        ownerId,
        f.operationId,
        f.ticketId,
        f.leaseId,
        f.allocationId,
        f.generation,
        f.controlVersion,
        origin.identity.installationId,
      ],
    ));
  }
  async reconcile(grant: StorageReclaimGrant): Promise<StorageReclaimOutcome> {
    const provider = this.providers[grant.origin.backendKind];
    if (!hasReclaim(provider)) return { kind: "unsupported" };
    return provider.reclaimStorageReplica(grant);
  }
  /** Called by the actual release commit and existing maintenance/restart, not a second idle poll. */
  wake(): void {
    if (
      this.closed ||
      (!this.registry &&
        !this.stagedDependencies &&
        !Object.values(this.providers).some(hasReclaim))
    )
      return;
    this.requested = true;
    if (this.running) return;
    this.running = (async () => {
      while (this.requested && !this.closed) {
        this.requested = false;
        await this.drain();
      }
    })()
      .catch(this.onFailure)
      .finally(() => {
        this.running = undefined;
        if (this.requested && !this.closed) this.wake();
      });
  }
  private async drain(): Promise<void> {
    const owners = await this.db.all<{ owner_id: string }>(
      `SELECT DISTINCT owner_id FROM checkout_storage_replicas
      WHERE (kind='local' AND (json_type(evidence_json,'$.releaseAuthority')='object' OR location_ref='blank:workspace'))
        OR (kind='registry' AND ?=1)
      UNION SELECT DISTINCT owner_id FROM checkout_storage_checkpoints WHERE json_type(value_json,'$.releaseAuthority')='object'`,
      [this.registry ? 1 : 0],
    );
    await Promise.all(
      owners.map(async ({ owner_id: owner }) => {
        const attempted = new Set<string>();
        let pending = await this.storage.pendingNativeReclaims(owner);
        while (!this.closed) {
          const versions = new Set([
            ...pending,
            ...(await this.storage.reclaimableVersions(owner, 200)),
          ]);
          pending = [];
          let newAttempt = false;
          for (const versionId of versions) {
            if (this.closed) return;
            if (attempted.has(versionId)) continue;
            attempted.add(versionId);
            const actionable = await this.db.get(
              "SELECT 1 FROM checkout_storage_replicas WHERE owner_id=? AND version_id=? AND ((kind='local' AND (json_type(evidence_json,'$.releaseAuthority')='object' OR location_ref='blank:workspace')) OR (kind='registry' AND ?=1))",
              [owner, versionId, this.registry ? 1 : 0],
            );
            if (actionable) {
              newAttempt = true;
              await this.storage
                .reconcileNativeVersionReclaim(
                  owner,
                  versionId,
                  this,
                  this.registry,
                )
                .catch(this.onFailure);
            }
          }
          if (!newAttempt) break;
        }
        for (const checkpointId of await this.storage.pendingNativeCheckpoints(
          owner,
        )) {
          if (this.closed) return;
          await this.storage
            .reconcileNativeCheckpointReclaim(owner, checkpointId, this)
            .catch(this.onFailure);
        }
      }),
    );
    if (!this.closed) await this.stagedDependencies?.().catch(this.onFailure);
  }
  async close(): Promise<void> {
    this.closed = true;
    await this.running;
  }
}
