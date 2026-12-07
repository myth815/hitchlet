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
    return (
        facts.phase === "ready" &&
        facts.desiredState === "present" &&
        facts.observedState === "running" &&
        facts.claimedAtMs !== null &&
        Number.isSafeInteger(facts.generation) &&
        facts.generation === generation &&
        facts.expiresAtMs !== null &&
        usage.isUsable({ state: facts.leaseState, claimedAtMs: facts.claimedAtMs, expiresAtMs: facts.expiresAtMs }, now) &&
        facts.networkRevoked === false &&
        facts.storageRevoked === false
    );
}
