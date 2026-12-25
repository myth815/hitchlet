import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { openStorage, type Storage } from "@hitchlet/sqlite";
import type { Statement } from "@hitchlet/sqlite/protocol";

it("rejects a ledger stored under the wrong Ticket before applying companion writes", checkLedgerIdentity);
it("blocks companion writes when the contract is missing or recalled", checkRecalledAcceptance);
it("rejects a different command under an already used recall key", checkRecallReplay);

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
 * Verifies that only a live contract can authorize acceptance and its companion writes.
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
        await expect(ledger.acceptFirstUse("missing", "tenant", "missing-proposal", [
            { kind: "run", sql: "INSERT INTO companion_writes VALUES ('missing')" },
        ])).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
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
        expect(await storage.all("SELECT id FROM companion_writes")).toEqual([]);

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
