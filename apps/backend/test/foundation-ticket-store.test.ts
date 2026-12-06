import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    InMemoryTicketStore,
    TicketCommandKind,
    TicketErrorCode,
    TicketManager,
    type ITicketPolicy,
    type ITicketStore,
    type OfferTicketCommand,
    type TicketCommandRecord,
    type TicketCommitResult,
    type TicketLedger,
    type TicketReceipt,
    type TicketStoreCommit,
} from '@differentiableai/foundation/tickets';
import { afterEach, expect, it } from 'vitest';
import { FoundationTicketStore } from '../dist/tickets/storage/foundation-ticket-store.js';
import { openStorage, type Storage } from '../dist/persistence/index.js';
import type { Statement } from '../dist/persistence/protocol.js';

/** Resource assignments used by these SQLite fixtures. */
interface Scope
{
    /** Acting pool in the fixture. */
    readonly pool: string;
}

/** Provider observations used by these SQLite fixtures. */
interface Evidence
{
    /** Provider operation in the fixture. */
    readonly operationId: string;
}

/** One test's exclusive worker connection and independent data directory. */
interface Fixture
{
    /** Disposable path used for restart checks. */
    readonly path: string;
    /** Current access to the serving SQLite worker. */
    storage: Storage;
}

/**
 * Allows the fixture to exercise the storage boundary without a resource policy.
 * @returns Whether the action is permitted.
 */
function allow(): boolean
{
    return true;
}

const fixtures: Fixture[] = [];
const policy: ITicketPolicy<Scope, Evidence> = { canDelegate: allow, validateEvidence: allow };

/**
 * Builds one valid root contract to commit through Foundation.
 * @param id - Suffix used to distinguish both command and ticket.
 * @param expiresAt - Optional deadline in Unix milliseconds.
 * @returns A prepared offer using known fixture identities.
 */
function offer(id: string, expiresAt: number | null = null): OfferTicketCommand<Scope>
{
    return {
        kind: TicketCommandKind.Offer,
        id: 'offer-' + id,
        ticketId: 'ticket-' + id,
        actorId: 'controller',
        fulfillerId: 'tenant',
        parent: null,
        terms: { scope: { pool: 'test' }, expiresAt, canDelegate: false },
    };
}

/**
 * Creates a disposable SQLite worker with a table representing physical intents.
 * @returns The real worker and data directory for this fixture.
 */
async function openFixture(): Promise<Fixture>
{
    const path: string = await mkdtemp(join(tmpdir(), 'hitchlet-contract-store-'));
    const storage: Storage = await openStorage(path);
    const fixture: Fixture = { path, storage };
    fixtures.push(fixture);
    await storage.run('CREATE TABLE fixture_intents(command_id TEXT PRIMARY KEY) STRICT');
    return fixture;
}

/**
 * Builds the existing-style statement to bind a resource intent to the same write.
 * @param record - The last staged Foundation command and receipt.
 * @returns Statements the worker applies after winning the revision and time window.
 */
function physicalIntent(record: TicketCommandRecord<Scope, Evidence>): readonly Statement[]
{
    return [{
        kind: 'run',
        sql: 'INSERT INTO fixture_intents(command_id) VALUES (?)',
        params: [record.command.id],
        expectChanges: 1,
    }];
}

/**
 * Adds a losing physical compare-and-swap after the resource intent write.
 * @param record - Command that would otherwise be saved successfully.
 * @returns Statements that must all roll back when the second write rejects.
 */
function conflictingIntent(record: TicketCommandRecord<Scope, Evidence>): readonly Statement[]
{
    return [...physicalIntent(record), {
        kind: 'run',
        sql: "UPDATE fixture_intents SET command_id = 'revised' WHERE command_id = 'absent'",
        expectChanges: 1,
    }];
}

/**
 * Closes SQLite before disposing its fixture files.
 */
async function closeFixtures(): Promise<void>
{
    for (const fixture of fixtures.splice(0))
    {
        await fixture.storage.close();
        await rm(fixture.path, { recursive: true, force: true });
    }
}

afterEach(closeFixtures);

/**
 * Verifies committed receipts and companion writes survive controller restart and replay.
 */
async function checkRestart(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    const store: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    const command: OfferTicketCommand<Scope> = offer('first');
    const manager: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(store, policy);
    const receipt: TicketReceipt = await manager.execute(command);
    expect(receipt.committedAt).toBeGreaterThan(0);
    await fixture.storage.close();
    fixture.storage = await openStorage(fixture.path);

    const reopened: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    const restarted: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(reopened, policy);
    expect(await restarted.execute(command)).toEqual(receipt);
    expect(await restarted.getReceipt(command.id, command.actorId)).toEqual(receipt);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents')).toEqual([{ command_id: command.id }]);
    expect(await new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'other').load()).toEqual({
        revision: 0,
        tickets: [],
        commands: [],
    });
}

it('commits a physical intent and its original receipt together, including after restart', checkRestart);

/**
 * Verifies a companion resource CAS rolls back earlier statements and the Foundation receipt.
 */
async function checkCompanionRollback(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    const losing: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', conflictingIntent);
    const command: OfferTicketCommand<Scope> = offer('collision');
    const manager: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(losing, policy);
    await expect(manager.execute(command)).rejects.toMatchObject({
        code: TicketErrorCode.CommitUnknown,
        cause: { code: 'STORAGE_CAS_FAILED' },
    });
    expect((await losing.load()).revision).toBe(0);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents')).toEqual([]);

    const valid: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    expect(await new TicketManager<Scope, Evidence>(valid, policy).execute(command)).toMatchObject({ ledgerRevision: 1 });
}

it('rolls back both ledgers if a companion compare-and-swap rejects', checkCompanionRollback);

/**
 * Returns an application time before a short test deadline.
 * @returns A sample independent of the SQLite worker clock.
 */
function earlyClock(): number
{
    return 1;
}

/**
 * Verifies SQLite can refuse a deadline the application thought was still in the future.
 */
async function checkDatabaseClock(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    const store: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    const manager: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(store, policy, earlyClock);
    await expect(manager.execute(offer('expired', 2))).rejects.toMatchObject({ code: TicketErrorCode.Expired });
    expect((await store.load()).revision).toBe(0);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents')).toEqual([]);

    const deadline: number = Date.now() + 60_000;
    await manager.execute(offer('not-yet-expired', deadline));
    const fastManager: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(store, policy, futureClock);
    await expect(fastManager.execute({
        id: 'expire-early',
        kind: TicketCommandKind.Expire,
        ticketId: 'ticket-not-yet-expired',
        actorId: 'controller',
        expectedRevision: 1,
    })).rejects.toMatchObject({ code: TicketErrorCode.InvalidState });
    expect((await store.load()).revision).toBe(1);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents')).toEqual([{ command_id: 'offer-not-yet-expired' }]);

    /**
     * Evaluates expiration before SQLite reaches the actual deadline.
     * @returns Application time at the deadline.
     */
    function futureClock(): number
    {
        return deadline;
    }
}

it('uses the database clock and writes nothing outside the commit window', checkDatabaseClock);

/**
 * Verifies concurrent writers read the winning revision and append their own records once.
 */
async function checkRevisionRace(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    const left: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    const right: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    const issuer: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(left, policy);
    const deputy: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(right, policy);
    await Promise.all([issuer.execute(offer('left')), deputy.execute(offer('right'))]);
    const ledger: TicketLedger<Scope, Evidence> = await left.load();
    expect(ledger.commands.map(({ receipt }) => receipt.ledgerRevision)).toEqual([1, 2]);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents ORDER BY command_id')).toEqual([
        { command_id: 'offer-left' }, { command_id: 'offer-right' },
    ]);
}

it('resolves competing ledger revisions without duplicating physical intents', checkRevisionRace);

/**
 * Verifies that a matching revision cannot overwrite a previously issued receipt.
 */
async function checkHistoryImmutable(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    const store: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(fixture.storage, 'root', physicalIntent);
    const manager: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(store, policy);
    const original: OfferTicketCommand<Scope> = offer('original');
    const receipt: TicketReceipt = await manager.execute(original);
    const preview: InMemoryTicketStore<Scope, Evidence> = new InMemoryTicketStore<Scope, Evidence>(await store.load());
    await new TicketManager<Scope, Evidence>(preview, policy).execute(offer('next'));
    const proposed: TicketLedger<Scope, Evidence> = await preview.load();
    const altered: TicketCommandRecord<Scope, Evidence> = {
        command: original,
        receipt: { ...receipt, committedAt: receipt.committedAt + 1 },
    };
    await expect(store.commit({
        expectedRevision: 1,
        next: { ...proposed, commands: [altered, ...proposed.commands.slice(1)] },
        notBefore: null,
        before: null,
        readClock: Date.now,
    })).rejects.toMatchObject({ code: 'STORAGE_QUERY_FAILED' });
    expect(await manager.getReceipt(original.id, original.actorId)).toEqual(receipt);
    expect((await store.load()).revision).toBe(1);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents')).toEqual([{ command_id: original.id }]);
}

it('rejects rewritten command history even when the expected revision matches', checkHistoryImmutable);

/**
 * Verifies the locked adapter rejects candidates whose projection or receipt does not match replay.
 */
async function checkInvalidAppendProjection(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    const store: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(
        fixture.storage,
        'root',
        physicalIntent,
    );
    const manager: TicketManager<Scope, Evidence> = new TicketManager<Scope, Evidence>(store, policy);
    await manager.execute(offer('original'));
    const before: TicketLedger<Scope, Evidence> = await store.load();
    let staged: TicketStoreCommit<Scope, Evidence> | undefined;
    const preview: ITicketStore<Scope, Evidence> = {
        load: () => store.load(),
        /**
         * Captures a prepared append without applying it to the real storage fixture.
         * @param request - Prepared append to retain for the test.
         * @returns A synthetic commit result so the manager can finish preparation.
         */
        async commit(request: TicketStoreCommit<Scope, Evidence>): Promise<TicketCommitResult>
        {
            staged = request;
            return { kind: 'committed', committedAt: Date.now() };
        },
    };
    await new TicketManager<Scope, Evidence>(preview, policy).execute(offer('next'));
    expect(staged).toBeDefined();
    if (staged === undefined)
    {
        throw new Error('The fixture did not capture its prepared Foundation append');
    }

    const invalidProjection: TicketLedger<Scope, Evidence> = {
        ...staged.next,
        tickets: before.tickets,
    };
    await expect(store.commit({ ...staged, next: invalidProjection })).rejects.toMatchObject({
        code: 'STORAGE_QUERY_FAILED',
    });

    const lastRecord: TicketCommandRecord<Scope, Evidence> | undefined = staged.next.commands.at(-1);
    if (lastRecord === undefined)
    {
        throw new Error('The fixture append did not include a command record');
    }
    const invalidReceipt: TicketCommandRecord<Scope, Evidence> = {
        ...lastRecord,
        receipt: { ...lastRecord.receipt, changes: [] },
    };
    const invalidReceiptLedger: TicketLedger<Scope, Evidence> = {
        ...staged.next,
        commands: [...staged.next.commands.slice(0, -1), invalidReceipt],
    };
    await expect(store.commit({ ...staged, next: invalidReceiptLedger })).rejects.toMatchObject({
        code: 'STORAGE_QUERY_FAILED',
    });

    expect(await store.load()).toEqual(before);
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents ORDER BY command_id')).toEqual([
        { command_id: 'offer-original' },
    ]);
}

it('rejects a mismatched projection or appended receipt before writing either ledger', checkInvalidAppendProjection);

/**
 * Verifies the companion callback receives only the command represented by the persisted JSON snapshot.
 */
async function checkSnapshotAndCompanionCommandStayAligned(): Promise<void>
{
    const fixture: Fixture = await openFixture();
    let callbackCount: number = 0;
    const store: FoundationTicketStore<Scope, Evidence> = new FoundationTicketStore<Scope, Evidence>(
        fixture.storage,
        'root',
        (record: TicketCommandRecord<Scope, Evidence>): readonly Statement[] =>
        {
            callbackCount++;
            return physicalIntent(record);
        },
    );
    const preview: ITicketStore<Scope, Evidence> = {
        load: () => store.load(),
        /**
         * Retains the prepared append for the test without writing it.
         * @param request - Prepared append to retain.
         * @returns A synthetic commit result.
         */
        async commit(request: TicketStoreCommit<Scope, Evidence>): Promise<TicketCommitResult>
        {
            staged = request;
            return { kind: 'committed', committedAt: Date.now() };
        },
    };
    let staged: TicketStoreCommit<Scope, Evidence> | undefined;
    await new TicketManager<Scope, Evidence>(preview, policy).execute(offer('snapshot'));
    if (staged === undefined)
    {
        throw new Error('The fixture did not capture its prepared Foundation append');
    }
    const originalRecord: TicketCommandRecord<Scope, Evidence> | undefined = staged.next.commands.at(-1);
    if (originalRecord === undefined)
    {
        throw new Error('The fixture append did not include a command record');
    }
    const replacementRecord: TicketCommandRecord<Scope, Evidence> = {
        command: { ...originalRecord.command, id: 'different-command' },
        receipt: originalRecord.receipt,
    };
    Object.defineProperty(replacementRecord, 'toJSON', {
        value: (): TicketCommandRecord<Scope, Evidence> => originalRecord,
        enumerable: true,
    });
    const replacementLedger: TicketLedger<Scope, Evidence> = {
        ...staged.next,
        commands: [...staged.next.commands.slice(0, -1), replacementRecord],
    };
    const replacementRequest: TicketStoreCommit<Scope, Evidence> = { ...staged, next: replacementLedger };

    await expect(store.commit(replacementRequest)).rejects.toThrow(TypeError);
    expect(callbackCount).toBe(0);
    expect(await store.load()).toEqual({ revision: 0, tickets: [], commands: [] });
    expect(await fixture.storage.all('SELECT command_id FROM fixture_intents')).toEqual([]);
}

it('rejects custom command serialization before preparing a companion intent', checkSnapshotAndCompanionCommandStayAligned);
