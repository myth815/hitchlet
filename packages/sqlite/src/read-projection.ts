/** Scalar columns returned by the ticket and allocation projections. */
export type ReadRow = Record<string, string | number | bigint | null>;

/**
 * Reads a safe integer from a SQLite projection.
 * @param value - A projected column.
 * @returns The integer value or null when the column has no safe integer.
 */
export function integer(value: unknown): number | null {
  const number = typeof value === "bigint" ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number)
    ? number
    : null;
}

/**
 * Converts a projected epoch to a UTC timestamp.
 * @param value - A projected timestamp column.
 * @returns The timestamp or null when the column is absent.
 */
export function iso(value: unknown): string | null {
  const number: number | null = integer(value);
  return number === null ? null : new Date(number).toISOString();
}

/**
 * Parses optional JSON from a projected column.
 * @param value - The projected JSON column.
 * @returns Parsed data or null when unavailable.
 */
export function json(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

/**
 * Checks whether a projected JSON value has named fields.
 * @param value - The parsed value.
 * @returns Whether the value is a non-array record.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export { cursorEncode, cursorDecode } from "@hitchlet/environments";

/**
 * Projects the same confirmed lease facts for a ticket and its environment.
 * @param row - A read row with the original lease identity and deadlines.
 * @returns The projected lease or null before an allocation has a lease.
 */
export function projectLease(row: ReadRow) {
  return row.lease_id === null
    ? null
    : {
        id: row.lease_id,
        generation: integer(row.lease_generation),
        version: integer(row.lease_version),
        state: row.lease_state,
        claimBy: iso(row.claim_by_ms),
        claimedAt: iso(row.claimed_at_ms),
        expiresAt: iso(row.expires_at_ms),
        renewUntil: iso(row.renew_until_ms),
        revokedAt: iso(row.revoked_at_ms),
      };
}
