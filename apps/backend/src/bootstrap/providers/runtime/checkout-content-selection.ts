import { CheckoutStorageError } from "@hitchlet/resources/checkout-storage";
import type { CheckoutContentPort } from "@hitchlet/sqlite/checkout-storage";

/** Private provider selection dispositions; public failure vocabulary stays unchanged. */
export class CheckoutContentProviderUnsupported extends CheckoutStorageError {
  constructor(reason: string) {
    super("storage_content_unsupported", reason);
  }
}
export class CheckoutContentSourceOffline extends CheckoutStorageError {
  constructor(reason: string) {
    super("storage_unavailable", reason);
  }
}
/** Exact internal native bytes cannot be exported safely as a consumer representation. */
export class CheckoutContentPrivateRepresentation extends CheckoutStorageError {
  constructor(reason: string) {
    super("storage_content_unsupported", reason);
  }
}
const mayTryAnother = (
  error: unknown,
): error is CheckoutContentProviderUnsupported | CheckoutContentSourceOffline =>
  error instanceof CheckoutContentProviderUnsupported ||
  error instanceof CheckoutContentSourceOffline;

/** A verified alternate is independently selected by its own owner authority. Never mask native integrity/authorization failures. */
export function createCheckoutContentSelection(
  native: readonly CheckoutContentPort[],
  registry?: CheckoutContentPort,
): CheckoutContentPort {
  async function choose<T>(
    action: (port: CheckoutContentPort) => Promise<T>,
  ): Promise<T> {
    let offline: CheckoutContentSourceOffline | undefined,
      last: CheckoutContentProviderUnsupported | undefined;
    for (const port of native) {
      try {
        return await action(port);
      } catch (error) {
        if (!mayTryAnother(error)) throw error;
        if (error instanceof CheckoutContentSourceOffline) offline ??= error;
        else last = error;
      }
    }
    if (registry) {
      try {
        return await action(registry);
      } catch (error) {
        // Registry-only filesystem reads are explicitly unsupported until a real
        // readonly materialization exists. Do not hide native offline state.
        if (
          !(error instanceof CheckoutStorageError) ||
          error.code !== "storage_content_unsupported"
        )
          throw error;
        if (offline && !(error instanceof CheckoutContentPrivateRepresentation))
          throw offline;
        throw error;
      }
    }
    throw (
      offline ?? last ?? new CheckoutStorageError("storage_content_unsupported")
    );
  }
  return {
    read: (...args) => choose((port) => port.read(...args)),
    export: (...args) => choose((port) => port.export(...args)),
  };
}

/** Only recognized offline transport failures on a readonly probe before creating any helper. */
export function offlineProbeFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (
    error.message === "Device channel is offline" ||
    error.name === "TimeoutError"
  )
    return true;
  const code = (value: unknown) =>
    value && typeof value === "object" && "code" in value
      ? value.code
      : undefined;
  const unavailable = new Set([
    "ECONNREFUSED",
    "ECONNRESET",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ETIMEDOUT",
  ]);
  return (
    unavailable.has(String(code(error))) ||
    unavailable.has(String(code(error.cause)))
  );
}
