import type Database from "better-sqlite3";
import { mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { hostEnrollmentSecretRef } from "@hitchlet/inventory";

/** Moves runtime cardinality from the historical node rows to the active registration. */
export function rebuildNodesForRetirement(db: Database.Database): void {
  const table = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE type='table' AND name='nodes'",
    )
    .get() as { sql: string };
  const definition = table.sql.replace(
    /runtime_identity_id TEXT NOT NULL UNIQUE/u,
    "runtime_identity_id TEXT NOT NULL",
  );
  if (definition === table.sql) return;
  const related = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE tbl_name='nodes' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type,name",
    )
    .all() as { sql: string }[];
  db.exec(
    definition.replace(
      /^CREATE TABLE (?:nodes|"nodes")/u,
      "CREATE TABLE host_retirement_nodes",
    ),
  );
  db.exec(
    "INSERT INTO host_retirement_nodes SELECT * FROM nodes; DROP TABLE nodes; ALTER TABLE host_retirement_nodes RENAME TO nodes;",
  );
  for (const { sql } of related) db.exec(sql);
}

/** Moves unused invitation credentials out of the active store alongside the migration backup. */
export async function archiveUnusedEnrollmentSecrets(
  db: Database.Database,
  dataDir: string,
): Promise<void> {
  const unusedRows = db
    .prepare(
      "SELECT id FROM host_enrollments WHERE machine_id IS NULL AND host_identity IS NULL",
    )
    .all() as { id: string }[];
  if (unusedRows.length === 0) return;

  const prefixes = new Set(
    unusedRows.map(({ id }) => hostEnrollmentSecretRef(id).slice(7)),
  );
  const secretDir = join(dataDir, "secrets");
  const files = await readdir(secretDir).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const retired = files.filter((name) => {
    const match = /^([a-f0-9]{32})\.secret(?:\.[a-f0-9]{32}\.tmp)?$/u.exec(
      name,
    );
    return match?.[1] !== undefined && prefixes.has(match[1]);
  });
  if (retired.length === 0) return;

  const archive = join(dataDir, "backups", "retired-host-enrollment-secrets");
  await mkdir(archive, { mode: 0o700, recursive: true });
  for (const name of retired) {
    await rename(join(secretDir, name), join(archive, name));
  }
}
