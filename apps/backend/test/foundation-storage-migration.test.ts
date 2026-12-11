import { beforeEnergy } from "./ledger-before-energy.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { TicketCommandKind, TicketErrorCode, TicketManager, TicketSettlementKind, TicketStatus } from "@differentiableai/foundation/tickets";
import {
    LeaseContractEvidenceKind,
    type LeaseContractEvidence,
    type TicketReturnCandidate,
    type TicketReturnEvidenceSource,
} from "@hitchlet/contracts/ticket-return";
import {
    HitchletTicket,
    leaseContractPolicy,
    type LeaseContractScope,
} from "@hitchlet/tickets/contract";
import { FoundationTicketStore, SQLiteHitchletTicketLedger } from "@hitchlet/sqlite/tickets";
import { FoundationTicketReturnReconciler } from "@hitchlet/tickets";
import { openStorage, openStorageForRestore, type Storage } from "@hitchlet/sqlite";
import type { HitchletLeaseContract } from "@hitchlet/tickets/contract";
import type { Statement } from "@hitchlet/sqlite/protocol";

it("adds the Foundation schema to a Host Setup v8 backup without removing its entries", checkHostSetupUpgrade);
it("keeps existing Foundation v8 contracts and receipts when reopening a candidate database", checkLedgerUpgrade);
it("rejects a ledger stored under the wrong Ticket before applying companion writes", checkLedgerIdentity);
it("allows the historic no-ledger acceptance path and blocks a recalled contract from companion writes", checkRecalledAcceptance);
it("rejects a different command under an already used recall key", checkRecallReplay);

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
        expect(await storage.get("PRAGMA user_version")).toEqual({ user_version: 45n });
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
        const original: SQLiteHitchletTicketLedger = new SQLiteHitchletTicketLedger(storage);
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
        expect(await storage.get("PRAGMA user_version")).toEqual({ user_version: 45n });
        expect(await new SQLiteHitchletTicketLedger(storage).read("fixture")).toEqual(before);
        expect(await storage.get("SELECT snapshot_json FROM foundation_ticket_ledgers WHERE id = ?", ["fixture"])).toEqual(snapshot);
    }
    finally
    {
        await storage?.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Distinguishes an absent contract from an existing ledger bound to the wrong Ticket.
 */
async function checkLedgerIdentity(): Promise<void>
{
    const directory: string = await mkdtemp(join(tmpdir(), "hitchlet-foundation-identity-"));
    let storage: Storage | undefined;
    try
    {
        storage = await openStorage(directory);
        const contracts: SQLiteHitchletTicketLedger = new SQLiteHitchletTicketLedger(storage);
        await contracts.issue({ ticketId: "original", cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 }, "fixture-consumer", []);
        await storage.run("CREATE TABLE companion_writes (id TEXT PRIMARY KEY) STRICT");
        await storage.run("INSERT INTO foundation_ticket_ledgers(id, revision, snapshot_json) SELECT ?, revision, snapshot_json FROM foundation_ticket_ledgers WHERE id=?", ["misbound", "original"]);
        expect(await contracts.read("absent")).toBeUndefined();
        const companion: readonly Statement[] = [{ kind: "run", sql: "INSERT INTO companion_writes VALUES ('misbound')" }];
        await expect(new SQLiteHitchletTicketLedger(storage).acceptFirstUse("misbound", "fixture-consumer", "proposal", companion))
            .rejects.toThrow("Stored Foundation ledger does not contain its Ticket");
        expect(await storage.all("SELECT id FROM companion_writes")).toEqual([]);
    }
    finally
    {
        await storage?.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Writes a marker only if the original compatibility path is applicable.
 */
async function checkRecalledAcceptance(): Promise<void>
{
    const directory: string = await mkdtemp(join(tmpdir(), "hitchlet-foundation-recalled-"));
    let storage: Storage | undefined;
    let manager: TicketManager<LeaseContractScope, LeaseContractEvidence> | undefined;
    try
    {
        storage = await openStorage(directory);
        const contracts: SQLiteHitchletTicketLedger = new SQLiteHitchletTicketLedger(storage);
        const ledger: SQLiteHitchletTicketLedger = new SQLiteHitchletTicketLedger(storage);
        await storage.run("CREATE TABLE companion_writes (id TEXT PRIMARY KEY) STRICT");
        await ledger.acceptFirstUse("legacy", "tenant", "legacy-proposal", [
            { kind: "run", sql: "INSERT INTO companion_writes VALUES ('legacy')" },
        ]);
        await contracts.issue({ ticketId: "ticket", cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 }, "tenant", []);
        const evidence: LeaseContractEvidence = {
            ticketId: "ticket", kind: LeaseContractEvidenceKind.Provision, allocationId: "allocation", leaseId: "lease",
            generation: 1, controlVersion: 1, operationId: "provision",
        };
        await contracts.begin(evidence, 1, []);
        manager = new TicketManager(new FoundationTicketStore(storage, "ticket"), leaseContractPolicy);
        await manager.execute({
            id: "recall:ticket", kind: TicketCommandKind.Recall, ticketId: "ticket", expectedRevision: 2,
            actorId: "hitchlet:controller", reason: "ended",
        });
        await expect(ledger.acceptFirstUse("ticket", "tenant", "recalled-proposal", [
            { kind: "run", sql: "INSERT INTO companion_writes VALUES ('recalled')" },
        ])).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
        expect(await storage.all("SELECT id FROM companion_writes")).toEqual([{ id: "legacy" }]);

        // This fixture has a Foundation contract but no physical Ticket, lease or allocation rows.
        const candidate: TicketReturnCandidate = {
            ticketId: "ticket",
            reason: "ended",
            evidence: { ...evidence, kind: LeaseContractEvidenceKind.Cleanup, controlVersion: 2, operationId: "cleanup" },
        };
        const wrongGeneration: TicketReturnEvidenceSource = provideReturnEvidence({
            ...candidate,
            evidence: { ...candidate.evidence!, generation: 2 },
        });
        await expect(new FoundationTicketReturnReconciler(ledger, wrongGeneration).reconcileTerminations())
            .rejects.toMatchObject({ code: TicketErrorCode.EvidenceRejected });
        expect(await contracts.read("ticket")).toMatchObject({ status: TicketStatus.Recalling });
        expect(await new FoundationTicketReturnReconciler(ledger, provideReturnEvidence(candidate)).reconcileTerminations()).toBe(1);
        expect(await contracts.read("ticket")).toMatchObject({
            status: TicketStatus.Settled,
            settlement: { kind: TicketSettlementKind.Recalled, evidence: { operationId: "cleanup" } },
        });
    }
    finally
    {
        manager?.dispose();
        await storage?.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Shows that the return scan cannot acknowledge a different command occupying the original key.
 */
async function checkRecallReplay(): Promise<void>
{
    const directory: string = await mkdtemp(join(tmpdir(), "hitchlet-foundation-recall-replay-"));
    let storage: Storage | undefined;
    let manager: TicketManager<LeaseContractScope, LeaseContractEvidence> | undefined;
    try
    {
        const db: Storage = await openStorage(directory);
        storage = db;
        manager = new TicketManager(new FoundationTicketStore(db, "ticket"), leaseContractPolicy);
        await manager.execute(HitchletTicket.offer("recall:ticket", { ticketId: "ticket", cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 }, "tenant"));
        const source: TicketReturnEvidenceSource = provideReturnEvidence({ ticketId: "ticket", reason: "ended", evidence: null });
        const reconciliation: FoundationTicketReturnReconciler =
            new FoundationTicketReturnReconciler(new SQLiteHitchletTicketLedger(db), source);
        await expect(reconciliation.reconcileTerminations()).rejects.toMatchObject({ code: TicketErrorCode.IdempotencyConflict });
    }
    finally
    {
        manager?.dispose();
        await storage?.close();
        await rm(directory, { recursive: true, force: true });
    }
}

/**
 * Supplies one recorded return without requiring physical tables in the fixture.
 * @param candidate - Recorded termination and optional verified return evidence.
 * @returns A return evidence source for the fixture case.
 */
function provideReturnEvidence(candidate: TicketReturnCandidate): TicketReturnEvidenceSource
{
    return {
        /**
         * Provides the fixture's pending return.
         * @returns Facts supplied by this fixture.
         */
        async pendingReturns(): Promise<readonly TicketReturnCandidate[]>
        {
            return [candidate];
        },
    };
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
        raw.exec(beforeEnergy.join(";"));
        raw.exec("DROP TABLE system_profile_samples; DROP TABLE system_profiles; DROP TABLE lease_profile_retired_events; DROP TABLE lease_profile_events; DROP TABLE lease_profile_samples; DROP TABLE lease_profiles; DROP TABLE artifact_sources; DROP TABLE retired_provider_credentials; DROP TABLE public_cloud_machine_accounts; DROP TABLE public_cloud_accounts; DROP TRIGGER retiring_machine_cannot_admit; DROP TRIGGER retiring_machine_cannot_add_node; DROP TRIGGER active_native_runtime_unique; DROP INDEX nodes_runtime_membership; DROP TABLE host_retirements; DROP TABLE host_enrollments; DROP TABLE hitchlet_ticket_relations; DROP TRIGGER hyperv_base_draining_no_new_claim; DROP TABLE hyperv_ubuntu_bases; DROP TABLE ticket_tool_mounts; ALTER TABLE installations DROP COLUMN controller_origin; DELETE FROM schema_migrations WHERE version >= 10;");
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
