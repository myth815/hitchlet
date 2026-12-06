import Database from "better-sqlite3";
import { resolve } from "node:path";

/**
 * Copies a consistent SQLite backup into an isolated restore directory.
 * @param backupFile - Existing offline backup to verify and copy.
 * @param destinationFile - SQLite file to create for the restore workflow.
 * @returns Resolves when the verified database has been copied.
 */
export async function restoreVerifiedBackup(
  backupFile: string,
  destinationFile: string,
): Promise<void> {
  const source: Database.Database = new Database(resolve(backupFile), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const integrity = source.pragma("integrity_check") as {
      integrity_check: string;
    }[];
    if (
      integrity.length !== 1 ||
      integrity[0]?.integrity_check !== "ok" ||
      (source.pragma("foreign_key_check") as unknown[]).length
    ) {
      throw new Error("Backup failed consistency checks");
    }
    await source.backup(resolve(destinationFile));
  } finally {
    source.close();
  }
}
