import type { LeaseAccessFacts } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";

/** Lease facts whose timestamps are available for access issuance. */
export interface AccessibleLeaseFacts extends LeaseAccessFacts
{
    /** Time the allocation was claimed. */
    readonly claimedAtMs: number;
    /** Expiry to include in the access receipt. */
    readonly expiresAtMs: number;
}

/**
 * Bounds the access receipt by the current Lease and every applicable delegation grant.
 * @param facts - Accessible Lease timestamps and delegation facts.
 * @returns The latest authorized millisecond timestamp for the receipt.
 */
export function effectiveLeaseAccessExpiry(facts: AccessibleLeaseFacts): number
{
    return Math.min(facts.expiresAtMs, facts.authorityUntilMs ?? facts.expiresAtMs);
}

/**
 * Combines the Lease's use decision with current environment and grant facts.
 * @param facts - Lease state read from the current persisted allocation.
 * @param generation - Generation requested by the caller.
 * @param now - Current time in milliseconds.
 * @param usage - Lease policy responsible for first use and expiry.
 * @returns Whether the current lease is ready, active, unexpired, and unrevoked.
 */
export function isLeaseAccessible(
    facts: LeaseAccessFacts,
    generation: number,
    now: number,
    usage: LeaseUsagePort,
): facts is AccessibleLeaseFacts
{
    return facts.observedState === "running" && isLeaseAccessAuthorized(facts, generation, now, usage);
}

/**
 * Checks the current Lease and grants independently of workload power.
 * @param facts - Lease state read from the current persisted allocation.
 * @param generation - Generation requested by the caller.
 * @param now - Current time in milliseconds.
 * @param usage - Lease policy responsible for first use and expiry.
 * @returns Whether the current Lease authorizes operations on the allocation.
 */
export function isLeaseAccessAuthorized(
    facts: LeaseAccessFacts,
    generation: number,
    now: number,
    usage: LeaseUsagePort,
): facts is AccessibleLeaseFacts
{
    return (
        facts.phase === "ready" &&
        facts.desiredState === "present" &&
        facts.claimedAtMs !== null &&
        Number.isSafeInteger(facts.generation) &&
        facts.generation === generation &&
        facts.expiresAtMs !== null &&
        usage.isUsable({
            state: facts.leaseState,
            claimedAtMs: facts.claimedAtMs,
            expiresAtMs: facts.expiresAtMs,
            ...(facts.authorityUntilMs === undefined ? {} : { authorityUntilMs: facts.authorityUntilMs }),
        }, now) &&
        facts.networkRevoked === false &&
        facts.storageRevoked === false
    );
}
