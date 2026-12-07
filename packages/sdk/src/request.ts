import { ComputeClientError } from "./transport.js";

/**
 * Freezes a request and nested values before it is persisted or sent.
 * @param value - Validated request data.
 * @returns The same value, frozen recursively.
 */
export function freezeDeep<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeep(child);
  }
  return value;
}
/**
 * Converts schema validation failure into the SDK request error.
 * @param schema - Contract for the input value.
 * @param value - Input supplied by the caller.
 * @returns Validated input for transport.
 */
export function readRequest<T>(
  schema: { parse(value: unknown): T },
  value: unknown,
): T {
  try {
    return schema.parse(value);
  } catch (error) {
    throw new ComputeClientError({
      code: "INVALID_REQUEST",
      message: "The request does not match the public contract.",
      cause: error,
    });
  }
}
/**
 * Generates a new idempotency key using the host's cryptographic source.
 * @returns A new key for one request.
 */
export function randomKey(): string {
  if (!globalThis.crypto?.randomUUID)
    throw new ComputeClientError({
      code: "SDK_RANDOMNESS_UNAVAILABLE",
      message:
        "A cryptographic randomUUID implementation is required to create idempotency keys.",
    });
  return globalThis.crypto.randomUUID();
}
