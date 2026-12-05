import type Database from 'better-sqlite3';
import { jsonEqual, type JsonValue } from '@differentiableai/foundation/json';
import type { TicketCommitResult } from '@differentiableai/foundation/tickets';
import type { FoundationTicketWrite, Statement } from './protocol.js';

/** Commit position and original history read while holding SQLite's write lock. */
interface FoundationTicketPosition
{
    /** Previously persisted ledger revision. */
    readonly revision: bigint;
    /** Previous on-disk commands and receipts, encoded as JSON. */
    readonly commands_json: string;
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
): TicketCommitResult
{
    return database.transaction(apply).immediate();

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
        if (position !== undefined)
        {
            const previous: readonly JsonValue[] = JSON.parse(position.commands_json) as readonly JsonValue[];
            const proposed: Readonly<Record<'commands', readonly JsonValue[]>> = JSON.parse(write.snapshot) as Readonly<Record<'commands', readonly JsonValue[]>>;
            if (!jsonEqual(previous, proposed.commands.slice(0, -1)))
            {
                throw new Error('Foundation contract commit would alter the original command history');
            }
        }
        const clock: bigint | undefined = database.prepare<[], bigint>(
            `SELECT CAST(strftime('%s','now') AS INTEGER) * 1000
                    + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)`,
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
        database.prepare(
            `INSERT INTO foundation_ticket_ledgers(id, revision, snapshot_json)
             VALUES (?, ?, json_set(?, '$.commands[#-1].receipt.committedAt', ?))
             ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, snapshot_json = excluded.snapshot_json`,
        ).run(write.ledgerId, write.expectedRevision + 1, write.snapshot, committedAt);
        for (const statement of write.companionStatements)
        {
            execute(statement);
        }
        return { kind: 'committed', committedAt };
    }
}
