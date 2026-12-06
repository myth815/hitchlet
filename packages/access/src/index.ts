export { roleScopes, type AccessRole } from "./role-scopes.js";
export { rgb565Png } from "./rgb565-png.js";

/** Read-only domain fields used to determine whether a lease grants access. */
export interface LeaseAccessFacts
{
    /** Current allocation phase. */
    readonly phase: string;
    /** Contract lifecycle state. */
    readonly leaseState: string;
    /** Desired environment state. */
    readonly desiredState: string;
    /** Last observed environment state. */
    readonly observedState: string;
    /** Time the allocation was claimed, or null before claim. */
    readonly claimedAtMs: number | null;
    /** Current lease generation. */
    readonly generation: number | null;
    /** Current lease expiration timestamp. */
    readonly expiresAtMs: number | null;
    /** Whether network access has been revoked, or null if unknown. */
    readonly networkRevoked: boolean | null;
    /** Whether storage access has been revoked, or null if unknown. */
    readonly storageRevoked: boolean | null;
}

/** Lease facts whose timestamps are available for access issuance. */
export interface AccessibleLeaseFacts extends LeaseAccessFacts
{
    /** Time the allocation was claimed. */
    readonly claimedAtMs: number;
    /** Expiry to include in the access receipt. */
    readonly expiresAtMs: number;
}

/**
 * Checks the lease state shared by access grants and console operations.
 * @param facts - Lease state read from the current persisted allocation.
 * @param generation - Generation requested by the caller.
 * @param now - Current time in milliseconds.
 * @returns Whether the current lease is ready, active, unexpired, and unrevoked.
 */
export function isLeaseAccessible(
    facts: LeaseAccessFacts,
    generation: number,
    now: number,
): facts is AccessibleLeaseFacts
{
    return (
        facts.phase === "ready" &&
        facts.leaseState === "active" &&
        facts.desiredState === "present" &&
        facts.observedState === "running" &&
        Number.isSafeInteger(facts.claimedAtMs) &&
        Number.isSafeInteger(facts.generation) &&
        facts.generation === generation &&
        facts.expiresAtMs !== null &&
        Number.isSafeInteger(facts.expiresAtMs) &&
        facts.expiresAtMs > now &&
        facts.networkRevoked === false &&
        facts.storageRevoked === false
    );
}
