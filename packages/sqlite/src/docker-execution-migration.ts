import type Database from "better-sqlite3";

const dockerTables: readonly string[] = [
  "image_artifacts",
  "runtime_identities",
  "provider_connections",
  "nodes",
];

/**
 * Migrates operational Docker identity while preserving durable receipts and association IDs.
 * @param db - Exclusive worker connection with its verified v17 upgrade backup.
 */
export function migrateDockerExecution(db: Database.Database): void {
  assertRetiredDockerWorkDrained(db);
  db.pragma("foreign_keys = OFF");
  db.pragma("legacy_alter_table = ON");
  try {
    db.transaction(() => {
      for (const table of dockerTables) replaceDockerTable(db, table);
      const diskGate = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='allocation_runtime_disk_gate'",
        )
        .get() as { sql: string } | undefined;
      if (diskGate) {
        db.exec("DROP TRIGGER allocation_runtime_disk_gate");
        db.exec(diskGate.sql.replaceAll("'portainer'", "'docker'"));
      }
      db.exec(`UPDATE image_versions SET manifest_json=json_replace(manifest_json,'$.platform.provider','docker')
        WHERE json_extract(manifest_json,'$.platform.provider')='portainer';
        CREATE TABLE retired_provider_credentials (
          revision_id TEXT PRIMARY KEY REFERENCES provider_connection_revisions(id) ON DELETE RESTRICT,
          verified_at_ms INTEGER NOT NULL CHECK (verified_at_ms >= 0)
        ) STRICT;
        INSERT INTO schema_migrations(version,description,applied_at_ms)
        VALUES(18,'Native Docker execution identity and retired provider credentials',unixepoch('now')*1000);`);
      if (db.prepare("PRAGMA foreign_key_check").all().length)
        throw Error("Docker execution migration has foreign-key violations");
    }).immediate();
  } finally {
    db.pragma("legacy_alter_table = OFF");
    db.pragma("foreign_keys = ON");
  }
}

/**
 * Prevents a ledger with unfinished work on a retired transport or execution plan from starting.
 * @param db - Exclusive database connection used during migration.
 */
export function assertRetiredDockerWorkDrained(db: Database.Database): void {
  const affected = db
    .prepare(
      `SELECT 1 FROM allocations a JOIN nodes n ON n.id=a.node_id
     JOIN provider_connections c ON c.id=n.provider_connection_id
     LEFT JOIN provider_connection_revisions r ON r.id=c.current_revision_id
     WHERE (a.cleanup_status<>'complete' OR a.observed_state<>'absent') AND n.backend_kind IN ('docker','portainer') AND r.endpoint_ref IS NOT 'simulator://local'
       AND COALESCE(json_extract(r.config_json,'$.transport'),'')<>'ssh'
     UNION ALL
     SELECT 1 FROM operations o JOIN runtime_identities i ON i.id=o.runtime_identity_id
     JOIN provider_connection_revisions frozen ON frozen.id=o.connection_revision_id
     LEFT JOIN allocations a ON a.id=o.allocation_id
     WHERE i.backend_kind IN ('docker','portainer') AND frozen.endpoint_ref<>'simulator://local'
       AND (COALESCE(json_extract(frozen.config_json,'$.transport'),'')<>'ssh'
         OR json_extract(o.intent_json,'$.executionMode')='portainer')
       AND ((a.id IS NOT NULL AND (a.cleanup_status<>'complete' OR a.observed_state<>'absent'))
         OR (o.node_id IS NOT NULL AND o.state IN ('planned','running','unknown')))
     LIMIT 1`,
    )
    .get();
  if (affected)
    throw Error(
      "Portainer allocations must be drained before Docker execution migration",
    );
}

/**
 * Rebuilds one table whose provider enum was part of its original CHECK constraint.
 * @param db - Connection inside the migration transaction.
 * @param table - One of the four fixed Docker identity tables.
 */
function replaceDockerTable(db: Database.Database, table: string): void {
  const schema = db
    .prepare(
      "SELECT type,sql FROM sqlite_schema WHERE tbl_name=? AND sql IS NOT NULL ORDER BY type,name",
    )
    .all(table) as { type: string; sql: string }[];
  const original = schema.find((row) => row.type === "table");
  if (!original) throw Error("Docker execution migration is missing " + table);
  const quote = (id: string): string => '"' + id.replaceAll('"', '""') + '"';
  const old = quote(table);
  const copy = quote("docker_migration_" + table);
  const columns = db.pragma("table_info(" + old + ")") as { name: string }[];
  const expressions = columns.map(({ name }) => {
    if (name === "backend_kind")
      return "CASE WHEN backend_kind='portainer' THEN 'docker' ELSE backend_kind END";
    if (table === "nodes" && name === "config_json")
      return "CASE WHEN json_extract(config_json,'$.executionMode')='portainer' THEN json_replace(config_json,'$.executionMode','docker') ELSE config_json END";
    return quote(name);
  });
  db.exec(`ALTER TABLE ${old} RENAME TO ${copy}`);
  db.exec(original.sql.replaceAll("'portainer'", "'docker'"));
  db.exec(`INSERT INTO ${old}(${columns.map((column) => quote(column.name)).join(",")})
    SELECT ${expressions.join(",")} FROM ${copy}`);
  db.exec(`DROP TABLE ${copy}`);
  for (const row of schema) {
    if (row.type !== "table")
      db.exec(row.sql.replaceAll("'portainer'", "'docker'"));
  }
}
