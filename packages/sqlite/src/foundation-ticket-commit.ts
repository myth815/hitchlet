import type Database from 'better-sqlite3';
import { jsonEqual, type JsonValue } from '@differentiableai/foundation/json';
import {
    TicketLedgerSnapshot,
    type TicketCommitResult,
    type TicketLedger,
} from '@differentiableai/foundation/tickets';
import { CommitState } from '@differentiableai/foundation/persistence';
import type { FoundationTicketWorkerOutcome, FoundationTicketWrite, Statement } from './protocol.js';
import { sqliteCurrentTimeMs } from './transaction-clock.js';

/** Commit position and original history read while holding SQLite's write lock. */
interface FoundationTicketPosition
{
    /** Previously persisted ledger revision. */
    readonly revision: bigint;
    /** Previous on-disk commands and receipts, encoded as JSON. */
    readonly commands_json: string;
}

/** JSON snapshot after SQLite stamps the authoritative receipt time. */
interface StampedFoundationTicket
{
    /** Serialized ledger candidate whose final receipt has the commit timestamp. */
    readonly snapshot_json: string;
}

/**
 * Stamps a contract reply and applies its physical-resource intent in one transaction.
 *
 * The IMMEDIATE transaction holds the write lock before checking the revision and sampling the clock.
 * Companion compare-and-swap errors roll everything back and propagate to the caller.
 * @param database - This worker's serving SQLite connection.
 * @param write - Prepared contract write and any companion resource statements.
 * @param execute - Executes an existing Hitchlet statement on the locked worker connection.
 * @returns Commit confirmation, a stale revision, or an expired write window.
 */
export function commitFoundationTicket(
    database: Database.Database,
    write: FoundationTicketWrite,
    execute: (statement: Statement) => unknown,
): FoundationTicketWorkerOutcome
{
    const result: TicketCommitResult = database.transaction(apply).immediate();
    return result.kind === 'committed'
        ? { state: CommitState.Committed, receipt: result }
        : { state: CommitState.NotCommitted, reason: result };

    /**
     * Reads the locked position and writes all records before the transaction releases it.
     * @returns The actual result of attempting the staged write.
     */
    function apply(): TicketCommitResult
    {
        const position: FoundationTicketPosition | undefined = database.prepare<[string], FoundationTicketPosition>(
            `SELECT revision, json_extract(snapshot_json,'$.commands') AS commands_json
             FROM foundation_ticket_ledgers WHERE id = ?`,
        ).get(write.ledgerId);
        if ((position?.revision ?? 0n) !== BigInt(write.expectedRevision))
        {
            return { kind: 'conflict' };
        }
        const clock: bigint | undefined = database.prepare<[], bigint>(
            `SELECT ${sqliteCurrentTimeMs}`,
        ).pluck().get();
        if (clock === undefined)
        {
            throw new Error('SQLite could not read the resource contract commit time');
        }
        const committedAt: number = Number(clock);
        if ((write.notBefore !== null && committedAt < write.notBefore) || (write.before !== null && committedAt >= write.before))
        {
            return { kind: 'outside-window' };
        }
        const stamped: StampedFoundationTicket | undefined = database
            .prepare<[string, number], StampedFoundationTicket>(
                "SELECT json_set(?, '$.commands[#-1].receipt.committedAt', ?) AS snapshot_json",
            )
            .get(write.snapshot, committedAt);
        if (stamped === undefined)
        {
            throw new Error('SQLite could not stamp the Foundation contract receipt');
        }
        const candidate: unknown = JSON.parse(stamped.snapshot_json);
        const proposed: TicketLedger<JsonValue, JsonValue> = new TicketLedgerSnapshot<JsonValue, JsonValue>(
            candidate as TicketLedger<JsonValue, JsonValue>,
        ).read();
        if (proposed.revision !== write.expectedRevision + 1 || proposed.commands.length !== proposed.revision)
        {
            throw new Error('Foundation contract commit must append exactly one command');
        }
        const previous: readonly JsonValue[] = position === undefined
            ? []
            : JSON.parse(position.commands_json) as readonly JsonValue[];
        const proposedHistory: readonly JsonValue[] = proposed.commands.slice(0, -1) as unknown as readonly JsonValue[];
        if (!jsonEqual(previous, proposedHistory))
        {
            throw new Error('Foundation contract commit would alter the original command history');
        }
        database.prepare(
            `INSERT INTO foundation_ticket_ledgers(id, revision, snapshot_json)
             VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, snapshot_json = excluded.snapshot_json`,
        ).run(write.ledgerId, write.expectedRevision + 1, stamped.snapshot_json);
        for (const statement of write.companionStatements)
        {
            execute(statement);
        }
        return { kind: 'committed', committedAt };
    }
}
