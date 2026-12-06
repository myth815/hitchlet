import type { BackupView } from "@hitchlet/contracts/admin";

/** Current local storage admission state used by maintenance policy. */
export interface MaintenanceHealth
{
    /** Admission state identifier reported by storage. */
    readonly admission: string;
}

/** Persistence and backup actions required by the maintenance coordinator. */
export interface MaintenanceOperations
{
    /**
     * Reads the current admission state without starting maintenance.
     * @returns Current admission state.
     */
    health(): Promise<MaintenanceHealth>;
    /**
     * Samples available local capacity and updates the admission state.
     * @returns Admission state after the sample.
     */
    sampleDisk(): Promise<MaintenanceHealth>;
    /**
     * Lists backups that have passed local integrity checks.
     * @returns Verified backup creation times, newest first.
     */
    backups(): Promise<readonly Pick<BackupView, "createdAtMs">[]>;
    /**
     * Finds a prior operation receipt by its caller supplied identity.
     * @param key - Durable request identity.
     * @param actor - Caller identity used by idempotency.
     * @returns Existing receipt, if one has been accepted.
     */
    backupReceipt(key: string, actor: string): Promise<BackupView | undefined>;
    /**
     * Creates or resumes a backup using its original identity.
     * @param key - Optional durable request identity.
     * @param actor - Caller identity used by idempotency.
     * @param requestId - Optional audit request identity.
     * @returns The accepted or created backup receipt.
     */
    backup(key: string | undefined, actor: string, requestId: string | undefined): Promise<BackupView>;
    /**
     * Applies the configured backup retention policy.
     * @returns Resolves when retention is complete.
     */
    retainBackups(): Promise<unknown>;
}

/**
 * Removes history that is safe to prune at the supplied observation time.
 * @param now - Current controller time in epoch milliseconds.
 * @returns Resolves after eligible history has been removed.
 */
export type PruneMaintenanceHistory = (
    now: number,
) => Promise<unknown>;

/** Coordinates scheduled local maintenance through storage and retention ports. */
export class MaintenanceCoordinator
{
    /**
     * Connects maintenance policy to its storage operations.
     * @param operations - Reads and durable maintenance actions.
     * @param pruneHistory - Domain history retention operation.
     * @param now - Source of current time for periodic decisions.
     * @param rejectBackup - Backend error factory for a rejected backup request.
     */
    public constructor(
        private readonly operations: MaintenanceOperations,
        private readonly pruneHistory: PruneMaintenanceHistory,
        private readonly now: () => number = Date.now,
        private readonly rejectBackup: () => Error = () => new Error("Backup requires healthy local storage"),
    )
    {
    }

    /**
     * Returns an accepted backup replay before applying current admission checks.
     * @param key - Optional durable request identity.
     * @param actor - Caller identity used by idempotency.
     * @param requestId - Optional request identifier for audit records.
     * @returns The accepted or newly created backup receipt.
     */
    public async backup(key?: string, actor: string = "controller", requestId?: string): Promise<BackupView>
    {
        if (key)
        {
            const receipt: BackupView | undefined = await this.operations.backupReceipt(key, actor);
            if (receipt)
            {
                return receipt;
            }
        }
        const health: MaintenanceHealth = await this.operations.health();
        if (health.admission.startsWith("disk_"))
        {
            throw this.rejectBackup();
        }
        return this.operations.backup(key, actor, requestId);
    }

    /**
     * Runs one scheduled maintenance pass and creates a daily backup when due.
     */
    public async maintain(): Promise<void>
    {
        const health: MaintenanceHealth = await this.operations.sampleDisk();
        await this.pruneHistory(this.now());
        await this.operations.retainBackups();
        const backups: readonly Pick<BackupView, "createdAtMs">[] = await this.operations.backups();
        const last: Pick<BackupView, "createdAtMs"> | undefined = backups[0];
        if (
            ["open", "paused"].includes(health.admission) &&
            (!last || this.now() - last.createdAtMs >= 86_400_000)
        )
        {
            await this.backup();
        }
    }
}
