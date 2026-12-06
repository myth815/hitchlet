import { createHash } from "node:crypto";

/**
 * Identifies the exact durable canonical command payload.
 * @param value - The original request content.
 * @returns Stable SHA-256 fingerprint used by replay.
 */
export function fingerprintCommand(value: unknown): string
{
    return createHash("sha256").update(stable(value)).digest("hex");
}

/**
 * Preserves the canonical encoding used by committed command hashes.
 * @param value - Original request content.
 * @returns JSON encoded with stable property order.
 */
function stable(value: unknown): string
{
    if (Array.isArray(value))
    {
        return `[${value.map(stable).join(",")}]`;
    }

    if (typeof value === "object" && value !== null)
    {
        const record: Record<string, unknown> = value as Record<string, unknown>;
        return `{${Object.keys(record).sort().map(stableProperty.bind(undefined, record)).join(",")}}`;
    }

    return JSON.stringify(value);
}

/**
 * Encodes one property while keeping its name and value in the original hash format.
 * @param record - Parent object.
 * @param key - Property to encode.
 * @returns The serialized property.
 */
function stableProperty(record: Record<string, unknown>, key: string): string
{
    return `${JSON.stringify(key)}:${stable(record[key])}`;
}
