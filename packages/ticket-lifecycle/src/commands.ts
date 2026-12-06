import { fingerprintCommand } from "./command-content.js";
import type { TicketView } from "@hitchlet/contracts";
import { conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { IdempotencyCompletionRef } from "./termination-context.js";
import { TicketWriteConflict } from "./termination-store.js";

/** Reads the current Ticket through either authorized view. */
export interface TicketCommandReads
{
    /**
     * Reads a visible Ticket for its owner.
     * @param consumerId - Ticket owner.
     * @param ticketId - Original Ticket identifier.
     * @returns Owner-visible Ticket, if present.
     */
    get(consumerId: string, ticketId: string): Promise<TicketView | null>;

    /**
     * Reads a Ticket for a privileged caller.
     * @param ticketId - Original Ticket identifier.
     * @returns Ticket when present.
     */
    getAny(ticketId: string): Promise<TicketView | null>;
}

/** Key and target that identify the original Ticket command. */
export interface TicketCommandKey
{
    /** Authenticated principal that owns the key. */
    readonly consumerId: string;
    /** Scope of the command being replayed. */
    readonly scope: string;
    /** Idempotency key within the scope. */
    readonly key: string;
    /** Hash of the original command content. */
    readonly hash: string;
    /** Original Ticket identifier. */
    readonly ticketId: string;
}

/** Durable state of a command reservation. */
export interface TicketCommandJournalEntry
{
    /** Hash of the original command content. */
    readonly requestHash: string;
    /** Original Ticket identifier when the key reserved one. */
    readonly ticketId: string | null;
    /** Whether the command committed its durable receipt. */
    readonly completed: boolean;
}

/** Request to reserve an original command at a given time. */
export interface ReserveTicketCommand extends TicketCommandKey
{
    /** Current time recorded with the first reservation. */
    readonly now: number;
}

/** Authoritative result of reserving the command key. */
export interface ReservedTicketCommand
{
    /** Whether the insert was made by this caller. */
    readonly created: boolean;
    /** Authoritative command receipt. */
    readonly entry: TicketCommandJournalEntry;
}

/** Request to complete the original command. */
export interface FinishTicketCommand extends TicketCommandKey
{
    /** Whether the original Ticket has already reached release. */
    readonly released: boolean;
}

/** Durable reservation and replay operations for existing Ticket commands. */
export interface TicketCommandJournal
{
    /**
     * Reads an existing reservation by scope.
     * @param consumerId - Authenticated principal.
     * @param scope - Ticket command scope.
     * @param key - Key within the scope.
     * @returns Original receipt reservation if present.
     */
    get(consumerId: string, scope: string, key: string): Promise<TicketCommandJournalEntry | undefined>;

    /**
     * Reserves a key, or returns the existing reservation for that key.
     * @param input - Original command identity and timestamp.
     * @returns Whether this caller created the reservation and the authoritative entry.
     */
    reserve(input: ReserveTicketCommand): Promise<ReservedTicketCommand>;

    /**
     * Persists the completion of the original command.
     * @param input - Original command identity and current terminal outcome.
     */
    finish(input: FinishTicketCommand): Promise<void>;
}

/** Original intent for an idempotent command against an existing Ticket. */
export interface TicketCommand
{
    /** Authenticated principal that owns the key. */
    readonly consumerId: string;
    /** Whether the caller is authorized to address other owners' Tickets. */
    readonly anyOwner?: boolean;
    /** Original Ticket identifier. */
    readonly ticketId: string;
    /** Scope of the command being replayed. */
    readonly scope: string;
    /** Command key within its scope. */
    readonly key: string;
    /** Validated request data used to compare replays. */
    readonly body: unknown;
}

/**
 * Executes work whose receipt can be written with the Ticket transition.
 * @param ticket - Current visible Ticket.
 * @param completion - Receipt reference for the original command.
 */
export type TicketCommandWork = (ticket: TicketView, completion: IdempotencyCompletionRef) => Promise<void>;

/** Owner-scoped durable idempotency for commands whose target Ticket already exists. */
export class TicketCommandService
{
    /**
     * Receives independent query and command journal capabilities.
     * @param idempotency - Durable command receipts keyed by principal and scope.
     * @param queries - Authorized Ticket views used when work starts and returns.
     * @param now - Clock used to reserve the original key.
     */
    public constructor(
        private readonly idempotency: TicketCommandJournal,
        private readonly queries: TicketCommandReads,
        private readonly now: () => number = Date.now,
    )
    {
    }

    /**
     * Runs a new command or returns the original Ticket for a completed replay.
     * @param input - Principal, command identity and original request data.
     * @param work - Work that can commit the receipt atomically with the Ticket.
     * @returns The latest visible view of the original Ticket.
     */
    public async idempotent(input: TicketCommand, work: TicketCommandWork): Promise<TicketView>
    {
        const current: TicketView | null = await this.read(input);
        if (!current)
        {
            throw notFound();
        }

        const hash: string = fingerprintCommand({ ticketId: input.ticketId, body: input.body });
        const key: TicketCommandKey = {
            consumerId: input.consumerId,
            scope: input.scope,
            key: input.key,
            hash,
            ticketId: input.ticketId,
        };
        const reservation: ReservedTicketCommand =
            await this.idempotency.reserve({ ...key, now: this.now() });
        if (reservation.entry.requestHash !== hash)
        {
            throw conflict("idempotency_key_reused");
        }

        // A reserved key can survive a crash before the Ticket transition starts.
        if (!reservation.entry.completed || reservation.created)
        {
            try
            {
                await work(current, {
                    consumerId: key.consumerId,
                    routeScope: key.scope,
                    key: key.key,
                    requestHash: hash,
                    ticketId: key.ticketId,
                });
            }
            catch (error: unknown)
            {
                if (!(error instanceof TicketWriteConflict))
                {
                    throw error;
                }

                // Only the completed receipt for this exact command proves a competing write succeeded.
                const committed: TicketCommandJournalEntry | undefined =
                    await this.idempotency.get(key.consumerId, key.scope, key.key);
                if (committed?.requestHash !== hash || committed.ticketId !== key.ticketId || !committed.completed)
                {
                    throw error;
                }
            }
        }

        const latest: TicketView | null = await this.read(input);
        if (!latest)
        {
            throw notFound();
        }

        await this.idempotency.finish({ ...key, released: latest.phase === "released" });
        return latest;
    }

    /**
     * Reads the Ticket through the view authorized by the caller.
     * @param input - Scope and target of the current command.
     * @returns The current Ticket when visible.
     */
    private read(input: TicketCommand): Promise<TicketView | null>
    {
        return input.anyOwner
            ? this.queries.getAny(input.ticketId)
            : this.queries.get(input.consumerId, input.ticketId);
    }
}
