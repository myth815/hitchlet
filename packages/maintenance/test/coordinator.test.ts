import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
    MaintenanceCoordinator,
    type MaintenanceOperations,
} from "@hitchlet/maintenance";
import type { BackupView } from "@hitchlet/contracts/admin";

/**
 * Creates a verified backup receipt for maintenance policy tests.
 * @param createdAtMs - Receipt creation time.
 * @returns A complete verified receipt.
 */
function makeBackup(createdAtMs: number): BackupView
{
    return { id: randomUUID(), createdAtMs, sizeBytes: 12, verified: true };
}

/**
 * Creates the operation port with optional behavior overrides.
 * @param overrides - Operations replaced for a specific test.
 * @returns A complete maintenance port fixture.
 */
function makeOperations(overrides: Partial<MaintenanceOperations> = {}): MaintenanceOperations
{
    return {
        health: async () => ({ admission: "open" }),
        sampleDisk: async () => ({ admission: "open" }),
        backups: async () => [],
        backupReceipt: async () => undefined,
        backup: async (
            _key: string | undefined,
            _actor: string,
            _requestId: string | undefined,
        ) => makeBackup(10),
        retainBackups: async () => undefined,
        ...overrides,
    };
}

it("replays an accepted backup receipt before checking current disk admission", replayBeforeDiskGate);
it("blocks a new backup when storage is under a disk admission hold", blockBackupOnDiskHold);
it("prunes, retains and creates one daily backup during scheduled maintenance", scheduledMaintenance);

/**
 * Confirms accepted backup work is replayed before current admission is checked.
 */
async function replayBeforeDiskGate(): Promise<void>
{
    const receipt: BackupView = makeBackup(10);
    let backupCalls: number = 0;
    const operations: MaintenanceOperations = makeOperations({
        backupReceipt: async () => receipt,
        health: async () => ({ admission: "disk_low" }),
        backup: async () =>
        {
            backupCalls++;
            return receipt;
        },
    });
    const coordinator: MaintenanceCoordinator = new MaintenanceCoordinator(operations, async () => undefined);

    await expect(coordinator.backup("request-key")).resolves.toEqual(receipt);
    expect(backupCalls).toBe(0);
}

/**
 * Confirms a storage hold rejects a fresh backup before it reaches the adapter.
 */
async function blockBackupOnDiskHold(): Promise<void>
{
    let backupCalls: number = 0;
    const operations: MaintenanceOperations = makeOperations({
        health: async () => ({ admission: "disk_full" }),
        backup: async () =>
        {
            backupCalls++;
            return makeBackup(10);
        },
    });
    const coordinator: MaintenanceCoordinator = new MaintenanceCoordinator(
        operations,
        async () => undefined,
        Date.now,
        () => new Error("disk hold"),
    );

    await expect(coordinator.backup()).rejects.toThrow("disk hold");
    expect(backupCalls).toBe(0);
}

/**
 * Confirms a daily pass orders observation, pruning, backup retention and backup creation.
 */
async function scheduledMaintenance(): Promise<void>
{
    const calls: string[] = [];
    let now: number = 86_400_099;
    const operations: MaintenanceOperations = makeOperations({
        sampleDisk: async () =>
        {
            calls.push("sample");
            return { admission: "open" };
        },
        backups: async () => [makeBackup(100)],
        retainBackups: async () =>
        {
            calls.push("retain");
            now++;
        },
        health: async () => ({ admission: "open" }),
        backup: async () =>
        {
            calls.push("backup");
            return makeBackup(100);
        },
    });
    const coordinator: MaintenanceCoordinator = new MaintenanceCoordinator(
        operations,
        async (observedAtMs: number) =>
        {
            expect(observedAtMs).toBe(86_400_099);
            calls.push("prune");
        },
        () => now,
    );

    await coordinator.maintain();
    expect(calls).toEqual(["sample", "prune", "retain", "backup"]);
}
