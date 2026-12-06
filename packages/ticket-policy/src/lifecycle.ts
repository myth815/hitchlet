import type { TicketState, TerminalReason } from "@hitchlet/contracts";

/** Durable lifecycle phase projected by Hitchlet. */
export type TicketPhase = TicketState;

/** A direct release or a transition that requires physical cleanup. */
export interface TerminalDecision
{
    /** Queued applications release immediately; allocated Tickets enter cleanup. */
    readonly phase: "releasing" | "released";
    /** Durable reason recorded for this first terminal decision. */
    readonly reason: TerminalReason;
}

/**
 * Determines the terminal transition for an accepted Ticket.
 * @param phase - The Ticket's current durable phase.
 * @param reason - The business reason selected by the owner or controller.
 * @returns The phase and reason to persist.
 * @throws {Error} The Ticket already has a terminal decision.
 */
export function terminalReasonFor(phase: TicketPhase, reason: TerminalReason): TerminalDecision
{
    if (phase !== "queued" && phase !== "reserved" && phase !== "provisioning" && phase !== "ready")
    {
        throw new Error("Ticket already has a terminal decision");
    }
    return { phase: phase === "queued" ? "released" : "releasing", reason };
}

/**
 * Computes the exact Unix millisecond deadline from the accepted duration.
 * @param createdAtMs - The application's observed Unix time in milliseconds.
 * @param seconds - The approved positive integer duration in seconds.
 * @returns The deadline to compare against the same time domain.
 * @throws {RangeError} The duration or resulting timestamp is outside the safe integer range.
 */
export function leaseDeadline(createdAtMs: number, seconds: number): number
{
    if (!Number.isSafeInteger(createdAtMs) || !Number.isSafeInteger(seconds) || seconds <= 0)
    {
        throw new RangeError("Invalid lease deadline");
    }
    const durationMs: number = seconds * 1000;
    const deadline: number = createdAtMs + durationMs;
    if (!Number.isSafeInteger(durationMs) || !Number.isSafeInteger(deadline))
    {
        throw new RangeError("Invalid lease deadline");
    }
    return deadline;
}
