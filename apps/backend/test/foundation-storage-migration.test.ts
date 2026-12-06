import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { openStorage, openStorageForRestore, type Storage } from "../dist/persistence/index.js";
import { FoundationLeaseContracts, type HitchletLeaseContract } from "../src/tickets/contract/foundation-lease-contracts.js";

it("adds the Foundation schema to a Host Setup v8 backup without removing its entries", checkHostSetupUpgrade);
it("keeps existing Foundation v8 contracts and receipts when reopening a candidate database", checkLedgerUpgrade);

/**
 * Exercises recovery from the independently allocated Host Setup schema version.
 */
async function checkHostSetupUpgrade(): Promise<void>
{
    const directory: string = await mkdtemp(join(tmpdir(), "hitchlet-host-setup-v8-"));
    let storage: Storage | undefined;
    try
    {
        storage = await openStorage(directory);
        await storage.run(`CREATE TABLE host_setups (id TEXT PRIMARY KEY) STRICT`);
        await storage.run(`INSERT INTO host_setups VALUES ('host-fixture')`);
        await storage.close();
        storage = undefined;
        markVersionEight(directory, "Durable physical host installation and removal progress", true);

        storage = await openStorageForRestore(directory);
        expect(await storage.get("PRAGMA user_version")).toEqual({ user_version: 11n });
        expect(await storage.get("SELECT id FROM host_setups")).toEqual({ id: "host-fixture" });
        expect(await storage.all("SELECT id FROM foundation_ticket_ledgers")).toEqual([]);
        const backups: string[] = await readdir(join(directory, "backups"));
        expect(backups).toEqual([expect.stringMatching(/^upgrade-\d+-v8\.sqlite$/u)]);
    }
    finally
    {
        await storage?.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Exercises an upgrade of a ledger created by the first Foundation candidate.
 */
async function checkLedgerUpgrade(): Promise<void>
{
    const directory: string = await mkdtemp(join(tmpdir(), "hitchlet-foundation-v8-"));
    let storage: Storage | undefined;
    try
    {
        storage = await openStorage(directory);
        const original: FoundationLeaseContracts = new FoundationLeaseContracts(storage);
        await original.issue({ ticketId: "fixture", cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 }, "fixture-consumer", []);
        const before: HitchletLeaseContract | undefined = await original.read("fixture");
        const snapshot: Readonly<Record<"snapshot_json", string>> | undefined = await storage.get(
            "SELECT snapshot_json FROM foundation_ticket_ledgers WHERE id = ?", ["fixture"],
        );
        expect(before).toBeDefined();
        expect(snapshot).toBeDefined();
        await storage.close();
        storage = undefined;
        markVersionEight(directory, "Foundation resource contract ledgers", false);

        storage = await openStorage(directory);
        expect(await storage.get("PRAGMA user_version")).toEqual({ user_version: 11n });
        expect(await new FoundationLeaseContracts(storage).read("fixture")).toEqual(before);
        expect(await storage.get("SELECT snapshot_json FROM foundation_ticket_ledgers WHERE id = ?", ["fixture"])).toEqual(snapshot);
    }
    finally
    {
        await storage?.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Converts a disposable fixture into one of the two schema layouts that used version eight.
 * @param directory - Temporary database directory owned by the test.
 * @param description - Migration description for the specific candidate layout.
 * @param hostSetup - Whether this layout predates creation of the Foundation table.
 */
function markVersionEight(directory: string, description: string, hostSetup: boolean): void
{
    const raw: Database.Database = new Database(join(directory, "hitchlet.sqlite"), { fileMustExist: true });
    try
    {
        raw.exec("DROP TRIGGER hyperv_base_draining_no_new_claim; DROP TABLE hyperv_ubuntu_bases; DROP TABLE ticket_vscode_mounts; DELETE FROM schema_migrations WHERE version >= 10;");
        if (hostSetup)
        {
            raw.exec("DROP TABLE foundation_ticket_ledgers");
        }
        raw.prepare("UPDATE schema_migrations SET version = 8, description = ? WHERE version = 9").run(description);
        raw.pragma("user_version = 8");
    }
    finally
    {
        raw.close();
    }
}
