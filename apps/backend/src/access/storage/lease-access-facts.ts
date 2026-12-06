import type { LeaseAccessFacts } from "@hitchlet/access";
import { integer, type ReadRow } from "../../persistence/read-projection.js";

/**
 * Maps the SQLite projection into the database-neutral access policy input.
 * @param row - Current lease projection loaded by the persistence adapter.
 * @returns Domain-facing access facts with persistence field names hidden.
 */
export function toLeaseAccessFacts(row: ReadRow): LeaseAccessFacts {
  return {
    phase: String(row.phase),
    leaseState: String(row.lease_state),
    desiredState: String(row.desired_state),
    observedState: String(row.observed_state),
    claimedAtMs: integer(row.claimed_at_ms),
    generation: integer(row.generation),
    expiresAtMs: integer(row.expires_at_ms),
    networkRevoked: revocationFlag(row.network_revoked),
    storageRevoked: revocationFlag(row.storage_revoked),
  };
}

/**
 * Decodes a SQLite EXISTS result without granting access when a projection is missing.
 * @param value - Projected revocation flag.
 * @returns The revocation fact, or null for an invalid projection.
 */
function revocationFlag(value: unknown): boolean | null {
  const flag = integer(value);
  return flag === 0 ? false : flag === 1 ? true : null;
}
