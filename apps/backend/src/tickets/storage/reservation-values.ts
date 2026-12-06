import { createHash } from "node:crypto";

/**
 * Encodes accepted reservation data with the original deterministic key order.
 * @param value - JSON-compatible data to encode.
 * @returns The canonical JSON used by existing Ticket hashes.
 */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error("Value is not JSON serializable");
  return result;
}
/**
 * Identifies an accepted request or frozen selection.
 * @param value - The exact serialized input.
 * @returns Its SHA-256 hexadecimal digest.
 */
export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
/**
 * Reads persisted JSON with the reservation's diagnostic label.
 * @param value - Stored column value.
 * @param label - Field named in an invalid value error.
 * @returns Parsed JSON before any shape validation.
 */
export function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new Error(`Invalid ${label}`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error(`Invalid ${label}`);
  }
}
/**
 * Validates that a parsed value is a JSON object.
 * @param value - Parsed field or object to check.
 * @returns The object's fields.
 */
export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}
/**
 * Reads a required list of non-empty strings.
 * @param value - List field to validate.
 * @param label - Field named in an invalid value error.
 * @returns The validated string list.
 */
export function stringListRequired(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string" && item.length > 0)
  )
    throw new Error(`Invalid ${label}`);
  return value;
}
/**
 * Reads a permissive string list from stored capability data.
 * @param value - The stored list field.
 * @returns The complete string list, or an empty list if its shape is invalid.
 */
export function stringList(value: unknown): string[] {
  return Array.isArray(value) &&
    value.every((item): item is string => typeof item === "string")
    ? value
    : [];
}
/**
 * Validates a positive quota value.
 * @param value - The quota value.
 * @param label - Quota field used in diagnostics.
 * @returns The validated integer.
 */
export function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`Invalid consumer quota ${label}`);
  return value;
}
/**
 * Validates a quota value that may be zero.
 * @param value - The quota value.
 * @param label - Quota field used in diagnostics.
 * @returns The validated integer.
 */
export function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`Invalid consumer quota ${label}`);
  return value;
}
/**
 * Checks membership in an explicit or unrestricted scope.
 * @param scope - Stored authorization scope.
 * @param id - Resource ID to check.
 * @returns Whether the scope includes the resource.
 */
export function permits(scope: unknown, id: unknown): boolean {
  return scope === "all" || (Array.isArray(scope) && scope.includes(id));
}
