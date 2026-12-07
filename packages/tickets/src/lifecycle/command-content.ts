import { createHash } from "node:crypto";
import { canonicalJson } from "@hitchlet/contracts/internal";

/** Internal admission keys scoped to a specific issuing Ticket and consumer. */
export const delegationAdmissionKeyPrefix: string = "delegated:";

/**
 * Identifies the exact durable canonical command payload.
 * @param value - The original request content.
 * @returns Stable SHA-256 fingerprint used by replay.
 */
export function fingerprintCommand(value: unknown): string
{
    return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
