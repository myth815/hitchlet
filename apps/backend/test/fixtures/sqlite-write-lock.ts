import {
  openStorageWithWorker,
  type Storage,
} from "../../src/persistence/index.js";

/**
 * Opens an isolated SQLite fixture whose real writers may contend for the file lock.
 * @param directory - Temporary directory reserved for the test.
 * @returns The normal Controller storage API, backed by the native SQLite worker.
 */
export function openStorageForWriteLockTest(
  directory: string,
): Promise<Storage> {
  return openStorageWithWorker(
    directory,
    new URL("./sqlite-write-lock-worker.mjs", import.meta.url),
  );
}
