import type { JsonValue } from '@differentiableai/foundation/json';
import { CommitState } from '@differentiableai/foundation/persistence';
import {
    createTicketLedger,
    TicketLedgerSnapshot,
    type ITicketStore,
    type TicketCommandRecord,
    type TicketCommitResult,
    type TicketLedger,
    type TicketStoreCommit,
} from '@differentiableai/foundation/tickets';
import type { Storage } from '../index.js';
import type { FoundationTicketOutcome, Statement } from '../protocol.js';

/** One committed snapshot and its indexed revision in the resource ledger. */
interface StoredFoundationLedger
{
    /** Revision used by the worker's compare-and-swap. */
    readonly revision: bigint;
    /** History, receipts and current ticket projection at the same revision. */
    readonly snapshot_json: string;
}

/**
 * Reads a required enumerable own data property without invoking accessors.
 * @param source - Object that owns the requested property.
 * @param key - Property name to read.
 * @returns The property's stored value.
 * @throws {TypeError} The property is absent, non-enumerable, or an accessor.
 */
function readTicketDataProperty(source: object, key: string): unknown
{
    const descriptor: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
    {
        throw new TypeError('Foundation contract data requires enumerable own data properties');
    }
    return descriptor.value as unknown;
}

/**
 * Copies a JSON value while rejecting accessors and non-JSON object shapes.
 * @param value - Value supplied for persistence.
 * @param ancestors - Objects on the current traversal path.
 * @returns An isolated ordinary-data copy.
 * @throws {TypeError} The value is not finite JSON data or contains a cycle.
 */
function copyTicketJsonData(value: unknown, ancestors: WeakSet<object> = new WeakSet<object>()): unknown
{
    if (value === null || typeof value === 'string' || typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value)))
    {
        return value;
    }
    if (typeof value !== 'object')
    {
        throw new TypeError('Foundation contract data requires finite JSON values');
    }
    if (ancestors.has(value))
    {
        throw new TypeError('Foundation contract data contains a cycle');
    }
    ancestors.add(value);
    try
    {
        if (Array.isArray(value))
        {
            if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1)
            {
                throw new TypeError('Foundation contract data requires plain dense arrays');
            }
            const copy: unknown[] = [];
            for (let index: number = 0; index < value.length; index++)
            {
                copy.push(copyTicketJsonData(readTicketDataProperty(value, String(index)), ancestors));
            }
            return Object.freeze(copy);
        }
        const prototype: object | null = Object.getPrototypeOf(value) as object | null;
        if (prototype !== Object.prototype && prototype !== null)
        {
            throw new TypeError('Foundation contract data requires plain objects');
        }
        const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const key of Reflect.ownKeys(value))
        {
            if (typeof key !== 'string')
            {
                throw new TypeError('Foundation contract data requires string property names');
            }
            const item: unknown = readTicketDataProperty(value, key);
            Object.defineProperty(copy, key, {
                value: copyTicketJsonData(item, ancestors),
                enumerable: true,
                writable: true,
                configurable: true,
            });
        }
        return Object.freeze(copy);
    }
    finally
    {
        ancestors.delete(value);
    }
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
     * @throws {TypeError} The submitted data contains accessors or values outside the JSON data model.
     */
    public async commit(request: TicketStoreCommit<Scope, Evidence>): Promise<TicketCommitResult>
    {
        const expectedRevision: unknown = readTicketDataProperty(request, 'expectedRevision');
        const next: unknown = copyTicketJsonData(readTicketDataProperty(request, 'next'));
        const notBefore: unknown = readTicketDataProperty(request, 'notBefore');
        const before: unknown = readTicketDataProperty(request, 'before');
        if (typeof next !== 'object' || next === null || Array.isArray(next))
        {
            throw new RangeError('Foundation contract commit must append one command and receipt');
        }
        const ledger: TicketLedger<Scope, Evidence> = next as TicketLedger<Scope, Evidence>;
        if (!Array.isArray(ledger.commands))
        {
            throw new RangeError('Foundation contract commit must append one command and receipt');
        }
        const record: TicketCommandRecord<Scope, Evidence> | undefined = ledger.commands.at(-1);
        if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
            || !Number.isSafeInteger(ledger.revision) || ledger.revision !== expectedRevision + 1
            || ledger.commands.length !== ledger.revision || record === undefined
            || record.receipt.ledgerRevision !== ledger.revision)
        {
            throw new RangeError('Foundation contract commit must append one command and receipt');
        }
        if ((notBefore !== null && (typeof notBefore !== 'number' || !Number.isSafeInteger(notBefore) || notBefore < 0))
            || (before !== null && (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 0)))
        {
            throw new RangeError('Foundation contract commit window must use integer Unix milliseconds');
        }
        const snapshot: string = JSON.stringify(ledger);
        const outcome: FoundationTicketOutcome = await this.storage.commitFoundationTicket({
            ledgerId: this.ledgerId,
            expectedRevision,
            snapshot,
            notBefore: notBefore as number | null,
            before: before as number | null,
            companionStatements: this.buildCompanionStatements?.(record) ?? [],
        });
        if (outcome.state === CommitState.Unknown)
        {
            throw outcome.cause;
        }
        return outcome.state === CommitState.Committed ? outcome.receipt : outcome.reason;
    }
}
