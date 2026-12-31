import { spawn } from "node:child_process";
import { once } from "node:events";
import { openStorageWithWorker, type Storage } from "@hitchlet/sqlite";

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

/** Hold a genuine SQLite write lock in a separate process. OS file locks and
 * native addon instances must not depend on Vitest's worker/module topology. */
export async function holdSqliteWriteLock(
  path: string,
): Promise<{ close(): Promise<void> }> {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      String.raw`import Database from "better-sqlite3";
      const db = new Database(process.argv[1], { fileMustExist: true });
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("locked\n");
      process.stdin.resume();
      process.stdin.once("end", () => { db.exec("ROLLBACK"); db.close(); });`,
      path,
    ],
    {
      cwd: new URL("../../", import.meta.url),
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      child.stdin.end();
    }
    const [code] = await exited;
    if (code !== 0)
      throw new Error("SQLite write-lock fixture exited abnormally");
  };
  try {
    const [data] = await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => {
        throw new Error(
          "SQLite write-lock fixture exited before acquiring lock",
        );
      }),
    ]);
    if (String(data) !== "locked\n")
      throw new Error("SQLite write-lock fixture did not confirm acquisition");
    return { close };
  } catch (error) {
    child.stdin.end();
    await exited;
    throw error;
  }
}
