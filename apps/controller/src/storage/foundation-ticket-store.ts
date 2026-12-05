import type { JsonValue } from '@differentiableai/foundation/json';
import {
    createTicketLedger,
    TicketLedgerSnapshot,
    type ITicketStore,
    type TicketCommandRecord,
    type TicketCommitResult,
    type TicketLedger,
    type TicketStoreCommit,
} from '@differentiableai/foundation/tickets';
import type { Storage } from './index.js';
import type { Statement } from './protocol.js';

/** One committed snapshot and its indexed revision in the resource ledger. */
interface StoredFoundationLedger
{
    /** Revision used by the worker's compare-and-swap. */
    readonly revision: bigint;
    /** History, receipts and current ticket projection at the same revision. */
    readonly snapshot_json: string;
}

/**
 * SQLite adapter for one Foundation contract tree within Hitchlet's serving database.
 *
 * A controller operation may contribute existing resource statements to the same commit.
 * The controller owns the supplied storage connection and its lifecycle.
 */
export class FoundationTicketStore<Scope = JsonValue, Evidence = JsonValue> implements ITicketStore<Scope, Evidence>
{
    /**
     * Binds this adapter to a ledger and, when necessary, a resource operation.
     * @param storage - Current Hitchlet SQLite worker connection.
     * @param ledgerId - Stable ID shared by the root contract and its subcontracts.
     * @param buildCompanionStatements - Prepares SQL only, synchronously, for the command being appended.
     * The callback can be called again if a concurrent command advances the ledger.
     */
    public constructor(
        private readonly storage: Storage,
        private readonly ledgerId: string,
        private readonly buildCompanionStatements?: (record: TicketCommandRecord<Scope, Evidence>) => readonly Statement[],
    )
    {
    }

    /**
     * Restores a consistent Foundation ledger from the same SQLite worker that commits it.
     * @returns The latest validated snapshot or an empty ledger before the first committed command.
     */
    public async load(): Promise<TicketLedger<Scope, Evidence>>
    {
        const row: StoredFoundationLedger | undefined = await this.storage.get<StoredFoundationLedger>(
            'SELECT revision, snapshot_json FROM foundation_ticket_ledgers WHERE id = ?', [this.ledgerId],
        );
        if (row === undefined)
        {
            return createTicketLedger<Scope, Evidence>();
        }
        const stored: unknown = JSON.parse(row.snapshot_json);
        const ledger: TicketLedger<Scope, Evidence> = new TicketLedgerSnapshot<Scope, Evidence>(
            stored as TicketLedger<Scope, Evidence>,
        ).read();
        if (BigInt(ledger.revision) !== row.revision)
        {
            throw new Error('Stored Foundation contract revision does not match its snapshot');
        }
        return ledger;
    }

    /**
     * Saves the next Foundation revision and its resource intent with a database-stamped receipt.
     * @param request - Command projection and window prepared by the Foundation manager.
     * @returns The committed timestamp or the reason the database rejected this revision.
     * @throws {RangeError} The submitted snapshot does not append exactly one command or its time bounds are invalid.
     */
    public async commit(request: TicketStoreCommit<Scope, Evidence>): Promise<TicketCommitResult>
    {
        const { expectedRevision, next, notBefore, before }: TicketStoreCommit<Scope, Evidence> = request;
        const record: TicketCommandRecord<Scope, Evidence> | undefined = next.commands.at(-1);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(next.revision)
            || next.revision !== expectedRevision + 1 || next.commands.length !== next.revision
            || record === undefined || record.receipt.ledgerRevision !== next.revision)
        {
            throw new RangeError('Foundation contract commit must append one command and receipt');
        }
        if ((notBefore !== null && (!Number.isSafeInteger(notBefore) || notBefore < 0))
            || (before !== null && (!Number.isSafeInteger(before) || before < 0)))
        {
            throw new RangeError('Foundation contract commit window must use integer Unix milliseconds');
        }
        return this.storage.commitFoundationTicket({
            ledgerId: this.ledgerId,
            expectedRevision,
            snapshot: JSON.stringify(next),
            notBefore,
            before,
            companionStatements: this.buildCompanionStatements?.(record) ?? [],
        });
    }
}
