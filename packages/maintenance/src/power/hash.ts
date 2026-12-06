import { createHash } from "node:crypto";

/**
 * Hashes an existing serialization used by persisted power decisions.
 *
 * @param serialized - The UTF-8 string produced by the decision policy.
 * @returns The lowercase SHA-256 hexadecimal digest.
 */
export function sha256Hex(serialized: string): string
{
    return createHash("sha256").update(serialized).digest("hex");
}
