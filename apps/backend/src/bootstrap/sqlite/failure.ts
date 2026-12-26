import { StorageError } from "@hitchlet/sqlite";
import type { PersistenceFailure } from "../../entrypoints/http/app.js";

/**
 * Translates only persistence failures the Controller exposes to HTTP callers.
 * @param error - Error raised by the selected adapter.
 * @returns The public failure category or undefined for unrelated failures.
 */
export function classifyStorageFailure(
  error: unknown,
): PersistenceFailure | undefined {
  if (!(error instanceof StorageError)) return;
  switch (error.code) {
    case "STORAGE_MAINTENANCE":
      return "paused";
    case "STORAGE_FULL":
    case "STORAGE_IO":
    case "STORAGE_READ_ONLY":
    case "STORAGE_BUSY":
    case "STORAGE_WORKER_FAILED":
      return "unavailable";
    case "STORAGE_CAS_FAILED":
      return "stale";
    case "STORAGE_CONSTRAINT":
      return "constraint";
  }
}
