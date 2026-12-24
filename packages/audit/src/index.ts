import type { AdminCommandReview } from "@hitchlet/contracts/admin";

export { ResourceEventHistory } from "./resource-events.js";

/** Receipt returned to a management client reviewing a prior command. */
export interface ManagementCommandReceipt
{
    /** Idempotency key supplied by the command caller. */
    readonly key: string;
    /** Management command route path without the storage prefix. */
    readonly path: string;
    /** Whether the outcome is unknown or safely replayable. */
    readonly state: "unknown" | "completed";
    /** Recorded response status, or null when the outcome is unknown. */
    readonly status: number | null;
    /** Time when the original command was reserved. */
    readonly createdAtMs: number;
    /** Time when an operator reviewed the outcome, if reviewed. */
    readonly reviewedAtMs: number | null;
}

/** Command metadata needed to build a receipt without fetching its response. */
export interface ManagementCommandRecord
{
    /** Idempotency key supplied by the command caller. */
    readonly key: string;
    /** Management command route path. */
    readonly path: string;
    /** Whether the original outcome was durably recorded. */
    readonly responseAvailable: boolean;
    /** Status of the recorded response, if available. */
    readonly responseStatus: number | null;
    /** Original command reservation timestamp. */
    readonly createdAtMs: number;
    /** Operator review timestamp. */
    readonly reviewedAtMs: number | null;
}

/** Prior command identity and outcome availability needed for replay authorization. */
export interface CommandReplayRecord
{
    /** Canonical hash of the original command request. */
    readonly requestHash: string;
    /** Whether the original result is available to replay. */
    readonly responseAvailable: boolean;
}

/** A newly reserved command may execute once. */
export interface CommandReplayExecute
{
    /** Decision kind. */
    readonly kind: "execute";
}

/** A matching completed command returns its original response. */
export interface CommandReplayResponse
{
    /** Decision kind. */
    readonly kind: "replay";
}

/** A matching command exists but its outcome was not durably recorded. */
export interface CommandReplayUnknown
{
    /** Decision kind. */
    readonly kind: "unknown";
}

/** The idempotency key is already bound to a different command. */
export interface CommandReplayConflict
{
    /** Decision kind. */
    readonly kind: "conflict";
}

/** Result of evaluating an idempotent management command replay. */
export type CommandReplayDecision =
    | CommandReplayExecute
    | CommandReplayResponse
    | CommandReplayUnknown
    | CommandReplayConflict;

/** Human review information added to the command receipt. */
export type ManagementReviewDetails<T extends Record<string, unknown>> = T & {
    /** Fixed conclusion; reviewing a command does not alter its outcome. */
    readonly conclusion: "human_investigated; original outcome remains unchanged";
};

/**
 * Applies idempotent command replay rules to a persisted management receipt.
 * @param expectedHash - Canonical hash of the submitted command.
 * @param record - Prior command identity and availability of its outcome.
 * @param inserted - Whether the command key was newly reserved.
 * @returns Whether to execute, replay, report unknown outcome, or reject reuse.
 */
export function decideCommandReplay(
    expectedHash: string,
    record: CommandReplayRecord,
    inserted: boolean,
): CommandReplayDecision
{
    if (inserted)
    {
        return { kind: "execute" };
    }
    if (record.requestHash !== expectedHash)
    {
        return { kind: "conflict" };
    }
    if (!record.responseAvailable)
    {
        return { kind: "unknown" };
    }
    return { kind: "replay" };
}

/**
 * Maps storage fields into the stable management command receipt.
 * @param record - Command record loaded from its persistence adapter.
 * @returns Public command receipt without the original request or response data.
 */
export function managementCommandReceipt(
    record: ManagementCommandRecord,
): ManagementCommandReceipt
{
    return {
        key: record.key,
        path: record.path,
        state: record.responseAvailable ? "completed" : "unknown",
        status: record.responseStatus,
        createdAtMs: record.createdAtMs,
        reviewedAtMs: record.reviewedAtMs,
    };
}

/**
 * Adds the fixed audit conclusion used for a human investigation.
 * @param input - Validated management investigation fields.
 * @returns Audit details stating that the original outcome is unchanged.
 */
export function managementReviewDetails<T extends Record<string, unknown>>(
    input: T,
): ManagementReviewDetails<T>
{
    return {
        ...input,
        conclusion: "human_investigated; original outcome remains unchanged",
    };
}

/** Result of reserving one idempotent administrator command. */
export type AdminCommandPreparation =
    | Readonly<{
        /** A new command reservation must execute once. */
        fresh: true;
    }>
    | Readonly<{
        /** The command was completed earlier and its response may replay. */
        fresh: false;
        /** Original recorded response status. */
        status: number;
        /** Original recorded response body. */
        body: unknown;
    }>;

/** Persistence and audit port for idempotent administrator commands. */
export interface AdminCommandStore
{
    /**
     * Reserves the original command key or returns its recorded replay decision.
     * @param consumerId - Authenticated administrator owning the key.
     * @param key - Client idempotency key.
     * @param path - Management command route path without the storage prefix.
     * @param body - Request body hashed with the path for conflict detection.
     * @returns Fresh execution marker or the completed original response.
     */
    prepare(
        consumerId: string,
        key: string,
        path: string,
        body: unknown,
    ): Promise<AdminCommandPreparation>;

    /**
     * Records a completed response unless a server failure left the outcome unknown.
     * @param consumerId - Authenticated administrator owning the key.
     * @param key - Client idempotency key.
     * @param path - Management command route path without the storage prefix.
     * @param status - Recorded response status.
     * @param body - Safe response body to replay.
     * @returns Resolves when completion recording has been attempted.
     */
    complete(
        consumerId: string,
        key: string,
        path: string,
        status: number,
        body: unknown,
    ): Promise<unknown>;

    /**
     * Lists recent administrator command receipts without revealing secret responses.
     * @param consumerId - Authenticated administrator owning the commands.
     * @returns Recent receipts in reservation order, newest first.
     */
    receipts(consumerId: string): Promise<readonly ManagementCommandReceipt[]>;

    /**
     * Records an operator investigation without changing the original unknown outcome.
     * @param consumerId - Authenticated administrator performing the review.
     * @param input - Validated investigation fields and evidence target.
     * @param requestId - Audit request identity.
     * @returns Receipt for the reviewed command, even outside the recent-list window.
     */
    review(
        consumerId: string,
        input: AdminCommandReview,
        requestId: string,
    ): Promise<ManagementCommandReceipt>;
}
