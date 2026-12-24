import {
  ApiErrorResponseSchema,
  type ApiErrorResponse,
} from "@hitchlet/contracts";
import { ZodError, type ZodType, type z } from "zod";
import { ApplicationError } from "@hitchlet/contracts/application-errors";

/**
 * Builds the common HTTP error envelope.
 * @param requestId - The current request identifier.
 * @param code - The stable error code for the client.
 * @param retryable - Whether retrying the request may succeed.
 * @returns The validated error response.
 */
export function apiError(
  requestId: string,
  code: string,
  retryable: boolean,
): ApiErrorResponse {
  return ApiErrorResponseSchema.parse({
    error: { code, message: code, details: {}, retryable, requestId },
  });
}

/**
 * Parses incoming values using the route's protocol schema.
 * @param schema - The Zod schema for the protocol value.
 * @param value - The unvalidated input.
 * @returns The parsed, typed protocol value.
 * @throws {ApplicationError} If the value does not match the route schema.
 */
export function parseInput<Schema extends ZodType>(
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  try {
    return schema.parse(value);
  } catch (error) {
    if (error instanceof ZodError)
      throw new ApplicationError("invalid_request");
    throw error;
  }
}

/**
 * Reads JSON text from a persisted record.
 * @param value - The stored value.
 * @returns The parsed value or an empty object for invalid JSON text.
 */
export function safeJson(value: unknown): unknown {
  if (typeof value !== "string") return {};
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return {};
  }
}

/**
 * Converts the query string limit to the value expected by page schemas.
 * @param value - The unvalidated HTTP query.
 * @returns The query with any string limit converted to its numeric value.
 */
export function normalizeLimitQuery(value: unknown): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("limit" in value)
  )
    return value;
  const query = value as Record<string, unknown>;
  if (typeof query.limit !== "string") return value;
  return {
    ...query,
    limit: /^\d+$/.test(query.limit) ? Number(query.limit) : Number.NaN,
  };
}

/**
 * Reads a UUID from a named route parameter.
 * @param value - The unvalidated route parameter object.
 * @param key - The parameter containing the UUID.
 * @returns The validated UUID.
 * @throws {ApplicationError} If the parameter does not contain a UUID.
 */
export function uuidParam(value: unknown, key: string): string {
  const candidate =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)[key]
      : undefined;
  if (
    typeof candidate !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      candidate,
    )
  )
    throw new ApplicationError("invalid_request");
  return candidate;
}

/** Parses the optimistic entity version for administrative writes. */
export function ifMatchVersion(value: string | string[] | undefined): number {
  if (typeof value !== "string")
    throw new RangeError("If-Match entity version is required");
  const match = /^"?(\d+)"?$/.exec(value);
  const version = match ? Number(match[1]) : Number.NaN;
  if (!Number.isSafeInteger(version) || version < 1)
    throw new RangeError("If-Match entity version is invalid");
  return version;
}
