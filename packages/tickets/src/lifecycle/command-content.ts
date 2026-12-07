import { createHash } from "node:crypto";
import { canonicalJson } from "@hitchlet/contracts/internal";

/**
 * Identifies the exact durable canonical command payload.
 * @param value - The original request content.
 * @returns Stable SHA-256 fingerprint used by replay.
 */
export function fingerprintCommand(value: unknown): string
{
    return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
