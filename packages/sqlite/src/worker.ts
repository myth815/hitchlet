import { hostPowerPermitsDelivery } from "@hitchlet/inventory";
import Database from "better-sqlite3";
import {
  readFile,
  mkdir,
  writeFile,
  unlink,
  chmod,
  statfs,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { dirname, join } from "node:path";
import { commitFoundationTicket } from "./foundation-ticket-commit.js";
import {
  archiveUnusedEnrollmentSecrets,
  rebuildNodesForRetirement,
} from "./host-enrollment-migration.js";
import type { Command, Request, Reply, Statement } from "./protocol.js";

if (!parentPort) throw new Error("Storage worker requires a parent port");
const port = parentPort;
const dbPath = workerData as string;
let db: Database.Database | undefined;
let migrating = false;
import {
  assertRetiredDockerWorkDrained,
  migrateDockerExecution,
} from "./docker-execution-migration.js";

const storageSchemaVersion: number = 50;

function sqliteErrorCode(error: unknown): string {
  const nativeCode =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  if (
    error instanceof Error &&
    [
      "new admission is paused",
      "new allocation is paused",
      "new prewarm is paused",
    ].includes(error.message)
  )
    return "STORAGE_MAINTENANCE";
  if (nativeCode.startsWith("SQLITE_CONSTRAINT")) return "STORAGE_CONSTRAINT";
  if (nativeCode === "SQLITE_BUSY" || nativeCode === "SQLITE_LOCKED")
    return "STORAGE_BUSY";
  if (nativeCode === "SQLITE_FULL") return "STORAGE_FULL";
  if (
    nativeCode.startsWith("SQLITE_CORRUPT") ||
    nativeCode.startsWith("SQLITE_NOTADB")
  )
    return "STORAGE_CORRUPT";
  if (
    nativeCode.startsWith("SQLITE_IOERR") ||
    nativeCode.startsWith("SQLITE_CANTOPEN")
  )
    return "STORAGE_IO";
  if (nativeCode.startsWith("SQLITE_READONLY")) return "STORAGE_READ_ONLY";
  return error instanceof Error && error.name === "SqliteError"
    ? "STORAGE_SQLITE_ERROR"
    : "STORAGE_QUERY_FAILED";
}

function bind(
  params: readonly (string | number | bigint | Buffer | null | Uint8Array)[],
) {
  return params.map((value) =>
    value instanceof Uint8Array && !Buffer.isBuffer(value)
      ? Buffer.from(value)
      : value,
  );
}

function execute(statement: Statement): unknown {
  if (!db) throw new Error("Database is not open");
  const stmt = db.prepare(statement.sql);
  const params = bind(statement.params ?? []);
  if (statement.kind === "run") {
    const result = stmt.run(...params);
    if (statement.expectChanges !== undefined) {
      if (BigInt(result.changes) !== BigInt(statement.expectChanges)) {
        const error = new Error("Compare-and-swap condition failed");
        error.name = "StorageCasError";
        throw error;
      }
    }
    return {
      changes: BigInt(result.changes),
      lastInsertRowid: BigInt(result.lastInsertRowid),
    };
  }
  if (statement.kind === "get") return stmt.get(...params);
  return stmt.all(...params);
}

async function open(): Promise<void> {
  db = new Database(dbPath, { timeout: 5000 });
  db.defaultSafeIntegers(true);
  db.function(
    "hitchlet_host_allows_delivery",
    { deterministic: true },
    (lifecycle, observation, seen, now) =>
      Number(
        hostPowerPermitsDelivery(
          String(lifecycle),
          String(observation),
          seen === null ? null : Number(seen),
          Number(now),
        ),
      ),
  );
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  const mode = db.pragma("journal_mode = WAL", { simple: true });
  db.pragma("synchronous = FULL");
  if (mode !== "wal") throw new Error("SQLite WAL mode unavailable");
  const sqliteVersion = db
    .prepare("SELECT sqlite_version() AS version")
    .get() as { version: string };
  const [major, minor, patch] = sqliteVersion.version.split(".").map(Number);
  if (
    major! < 3 ||
    (major === 3 && (minor! < 51 || (minor === 51 && patch! < 3)))
  ) {
    throw new Error(
      `SQLite ${sqliteVersion.version} is below the required 3.51.3 baseline`,
    );
  }
  const lockMode = db.pragma("locking_mode = EXCLUSIVE", { simple: true });
  if (lockMode !== "exclusive")
    throw new Error("SQLite exclusive locking unavailable");

  const hasMigrations = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
    )
    .get();
  const versionRow = hasMigrations
    ? (db
        .prepare(
          "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
        )
        .get() as { version: bigint } | undefined)
    : undefined;
  migrating = !versionRow || versionRow.version < BigInt(storageSchemaVersion);
  if (versionRow && versionRow.version < BigInt(storageSchemaVersion)) {
    // Snapshot the original schema before any migration changes it.
    const backupDir = join(dirname(dbPath), "backups");
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    const space = await statfs(dirname(dbPath));
    const required =
      Number(db.pragma("page_count", { simple: true })) *
      Number(db.pragma("page_size", { simple: true }));
    if (Number(space.bavail) * Number(space.bsize) < required)
      throw new Error(
        "Insufficient reserve for pre-upgrade backup; remain in maintenance",
      );
    const snapshot = join(
      backupDir,
      `upgrade-${Date.now()}-v${versionRow.version}.sqlite`,
    );
    await db.backup(snapshot);
    await chmod(snapshot, 0o600);
    const check = new Database(snapshot, { fileMustExist: true });
    try {
      check.pragma("journal_mode = DELETE");
      verify(check);
    } finally {
      check.close();
    }
  }
  if (!versionRow) {
    const sql = await readFile(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "migrations/001-initial.sql",
      ),
      "utf8",
    );
    db.exec(sql);
  }
  let applied = db
    .prepare(
      "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
    )
    .get() as { version: bigint } | undefined;
  if (applied?.version === 1n) {
    const sql = await readFile(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "migrations/002-session-credential-lineage.sql",
      ),
      "utf8",
    );
    db.exec(sql);
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint } | undefined;
  }
  if (applied?.version === 2n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/003-validation-evidence.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint } | undefined;
  }
  if (applied?.version === 3n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/004-managed-resource-identities.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint } | undefined;
  }
  if (applied?.version === 4n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/005-host-observations.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint } | undefined;
  }
  if (applied?.version === 5n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/006-power-dry-run.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint } | undefined;
  }
  if (applied && applied.version < 7n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/007-operations-maintenance.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  // Version 8 was used by separate candidates. This additive migration also
  // runs on their databases and retains any existing Foundation ledger table.
  if (applied && applied.version < 9n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/009-foundation-ticket-ledgers.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 9n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/010-ticket-tool-mounts.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 10n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/011-hyperv-ubuntu-bases.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 11n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/012-ticket-delegations.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 12n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/013-ticket-tool-packs.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 13n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/014-host-enrollment.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 14n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/015-public-cloud-accounts.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 15n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/016-public-cloud-machine-accounts.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 16n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/017-hitchlet-platform-consumer.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 17n) {
    migrateDockerExecution(db);
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 18n) {
    assertRetiredDockerWorkDrained(db);
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/019-native-docker-access-recipe.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 19n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/020-artifact-sources.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 20n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/021-artifact-display-metadata.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 21n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/022-registry-owned-artifact-catalogue.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  // The released Phase 1 ledger and the device branch independently used 23/24.
  // Their physical changes survive; only free the conflicting version markers.
  if (applied?.version === 23n || applied?.version === 24n) {
    const normalized = db.prepare(`
      DELETE FROM schema_migrations WHERE
        (version=23 AND description='Durable lease tool unmount operations')
        OR (version=24 AND description='Retire the Docker image-store gate on allocation')
    `).run();
    if (normalized.changes > 0)
      applied = db.prepare("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get() as { version: bigint };
  }
  if (applied?.version === 22n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/023-lease-monitoring.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 23n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/024-profile-clock-and-events.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 24n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/025-profile-pending-reopen.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 25n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/026-profile-disabled-at.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 26n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/027-profile-oom-precision.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 27n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/028-system-profiles.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 28n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/030-direct-host-enrollment.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 30n) {
    const statement = await readFile(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "migrations/031-machine-display-names.sql",
      ),
      "utf8",
    );
    const connection = db;
    connection.pragma("foreign_keys = OFF");
    connection.pragma("legacy_alter_table = ON");
    try {
      connection
        .transaction(() => {
          connection.exec(statement);
          if (connection.prepare("PRAGMA foreign_key_check").get())
            throw new Error(
              "Machine display name migration broke a foreign key",
            );
        })
        .immediate();
    } finally {
      connection.pragma("legacy_alter_table = OFF");
      connection.pragma("foreign_keys = ON");
    }
    applied = connection
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 31n) {
    db.exec(
      await readFile(
        join(
          dirname(fileURLToPath(import.meta.url)),
          "migrations/032-remove-enrollment-progress.sql",
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 32n) {
    const statement = await readFile(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "migrations/033-retire-legacy-host-enrollment.sql",
      ),
      "utf8",
    );
    await archiveUnusedEnrollmentSecrets(db, dirname(dbPath));
    db.exec(statement);
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 33n) {
    const statement = await readFile(
      new URL("./migrations/034-host-retirement.sql", import.meta.url),
      "utf8",
    );
    const connection = db;
    connection.pragma("foreign_keys = OFF");
    connection.pragma("legacy_alter_table = ON");
    try {
      connection
        .transaction(() => {
          rebuildNodesForRetirement(connection);
          connection.exec(statement);
          if (connection.prepare("PRAGMA foreign_key_check").get())
            throw new Error("Host retirement migration broke a foreign key");
        })
        .immediate();
    } finally {
      connection.pragma("legacy_alter_table = OFF");
      connection.pragma("foreign_keys = ON");
    }
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 34n) {
    db.exec(
      await readFile(
        new URL("./migrations/035-host-capacity-recovery.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 35n) {
    db.exec(
      await readFile(
        new URL("./migrations/036-device-channel.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 36n) {
    db.exec(
      await readFile(
        new URL("./migrations/037-engine-installations.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 37n) {
    db.exec(
      await readFile(
        new URL("./migrations/038-no-nested-vms.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 38n) {
    db.exec(
      await readFile(
        new URL("./migrations/039-controller-address.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 39n) {
    db.exec(
      await readFile(
        new URL("./migrations/040-environment-power.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 40n) {
    db.exec(
      await readFile(
        new URL("./migrations/041-power-evidence.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 41n) {
    db.exec(
      await readFile(
        new URL("./migrations/042-smart-plugs.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 42n) {
    db.exec(
      await readFile(
        new URL("./migrations/043-smart-plug-providers.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 43n) {
    db.exec(
      await readFile(
        new URL("./migrations/044-ac-recovery.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 44n) {
    db.exec(
      await readFile(
        new URL("./migrations/045-device-admission.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 45n) {
    db.exec(
      await readFile(
        new URL("./migrations/046-consumer-remote.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 46n) {
    db.exec(
      await readFile(
        new URL("./migrations/047-desktop-packs.sql", import.meta.url),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  if (applied?.version === 47n) {
    db.exec(
      await readFile(
        new URL(
          "./migrations/048-lease-profile-event-cursor.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    applied = db
      .prepare(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
      )
      .get() as { version: bigint };
  }
  for (const [version, migration] of [
    [48n, "049-ticket-tool-unmounts.sql"],
    [49n, "050-retire-docker-allocation-disk-gate.sql"],
  ] as const) {
    if (applied?.version !== version) continue;
    db.exec(await readFile(new URL("./migrations/" + migration, import.meta.url), "utf8"));
    applied = db.prepare("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get() as { version: bigint };
  }
  if (applied?.version !== BigInt(storageSchemaVersion))
    throw new Error(
      `Unsupported schema version ${String(applied?.version ?? "none")}`,
    );
  db.pragma(`user_version = ${storageSchemaVersion}`);
  const fk = db.pragma("foreign_keys", { simple: true });
  const sync = db.pragma("synchronous", { simple: true });
  if ((fk !== 1 && fk !== 1n) || (sync !== 2 && sync !== 2n))
    throw new Error("SQLite durability configuration mismatch");
  // Acquire and retain SQLite's exclusive lock before accepting requests.
  db.exec("BEGIN EXCLUSIVE; SELECT 1 FROM schema_migrations; COMMIT;");
  migrating = false;
  await unlink(join(dirname(dbPath), "maintenance-state.json")).catch(
    () => undefined,
  );
}

async function handle(command: Command): Promise<unknown> {
  if (!db) throw new Error("Database is not open");
  if (command.kind === "backup") {
    await db.backup(command.destination);
    const backup = new Database(command.destination, { fileMustExist: true });
    try {
      backup.pragma("journal_mode = DELETE");
      verify(backup);
    } finally {
      backup.close();
    }
    return true;
  }
  if (command.kind === "check") {
    verify(db);
    return true;
  }
  if (command.kind === "close") {
    db.close();
    return true;
  }
  if (command.kind === "batch") {
    const tx = db.transaction((statements: readonly Statement[]) =>
      statements.map(execute),
    );
    return tx.immediate(command.statements);
  }
  if (command.kind === "foundation-ticket-commit") {
    return commitFoundationTicket(db, command.write, execute);
  }
  if (command.kind === "run") {
    const stmt = db.prepare(command.sql);
    const result = stmt.run(...bind(command.params ?? []));
    return {
      changes: BigInt(result.changes),
      lastInsertRowid: BigInt(result.lastInsertRowid),
    };
  }
  const stmt = db.prepare(command.sql);
  const params = bind(command.params ?? []);
  return command.kind === "get" ? stmt.get(...params) : stmt.all(...params);
}

void open().then(
  () =>
    port.postMessage({
      id: 0,
      result: {
        sqliteVersion: db?.prepare("SELECT sqlite_version() AS version").get(),
        schemaVersion: storageSchemaVersion,
      },
    }),
  async (error: unknown) => {
    if (migrating)
      await writeFile(
        join(dirname(dbPath), "maintenance-state.json"),
        JSON.stringify({
          state: "migration_failed",
          admission: "closed",
          preservedLedger: true,
        }),
        { mode: 0o600 },
      ).catch(() => undefined);
    port.postMessage({
      id: 0,
      error: {
        code: "STORAGE_OPEN_FAILED",
        message: error instanceof Error ? error.message : "Storage open failed",
      },
    });
    db?.close();
    process.exitCode = 1;
  },
);

// backup() is asynchronous. Queue all messages, including close, behind it.
// A plain async event callback would allow SQL/close to interleave with backup.
let queue = Promise.resolve();
port.on("message", (request: Request) => {
  queue = queue.then(async () => {
    try {
      const result = await handle(request.command);
      port.postMessage({ id: request.id, result } satisfies Reply);
    } catch (error) {
      const isCas = error instanceof Error && error.name === "StorageCasError";
      const code = isCas ? "STORAGE_CAS_FAILED" : sqliteErrorCode(error);
      const message = isCas
        ? "Compare-and-swap condition failed"
        : code === "STORAGE_CONSTRAINT"
          ? "SQLite constraint rejected the operation"
          : "Storage operation failed";
      port.postMessage({
        id: request.id,
        error: { code, message },
      } satisfies Reply);
    }
  });
});

function verify(database: Database.Database): void {
  const integrity = database.pragma("integrity_check") as {
    integrity_check: string;
  }[];
  if (
    integrity.length !== 1 ||
    integrity[0]?.integrity_check !== "ok" ||
    (database.pragma("foreign_key_check") as unknown[]).length !== 0
  )
    throw new Error("SQLite consistency check failed");
}
