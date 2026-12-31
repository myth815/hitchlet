import { randomUUID } from "node:crypto";
import {
  CheckoutDiskSetSchema,
  RetentionIntentSchema,
} from "@hitchlet/contracts";
import { CheckoutOperationFenceSchema } from "@hitchlet/contracts/internal";
import { planStorageCapture } from "@hitchlet/resources/checkout-storage";
import { hostPowerPermitsDelivery } from "@hitchlet/inventory";
import Database from "better-sqlite3";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { dirname, join } from "node:path";
import { commitFoundationTicket } from "./foundation-ticket-commit.js";
import type { Command, Request, Reply, Statement } from "./protocol.js";

if (!parentPort) throw new Error("Storage worker requires a parent port");
const port = parentPort;
const dbPath = workerData as string;
let db: Database.Database | undefined;
let initializing = false;
const storageSchemaVersion: number = 13;
const endpointsSchemaFile = new URL("./project-endpoints.sql", import.meta.url);
const schemaFile = new URL("./schema.sql", import.meta.url);
const networkSchemaFile = new URL("./managed-networks.sql", import.meta.url);
const admissionSchemaFile = new URL("./network-admission.sql", import.meta.url);
const projectSchemaFile = new URL("./project-workspaces.sql", import.meta.url);
const checkoutSchemaFile = new URL("./checkout-storage.sql", import.meta.url);
const checkoutArchiveSchemaFile = new URL(
  "./checkout-storage-archive.sql",
  import.meta.url,
);
const checkoutLineageSchemaFile = new URL(
  "./checkout-system-lineage.sql",
  import.meta.url,
);
const checkoutRegistryReclaimSchemaFile = new URL(
  "./checkout-storage-registry-reclaim.sql",
  import.meta.url,
);
const checkoutLocalEvictionSchemaFile = new URL(
  "./checkout-storage-local-eviction.sql",
  import.meta.url,
);
const checkoutRegistryDeleteIntentFile = new URL(
  "./checkout-storage-registry-delete-intents.sql",
  import.meta.url,
);
const checkoutStagingSchemaFile = new URL(
  "./checkout-storage-staging.sql",
  import.meta.url,
);
const checkoutVmArchiveLineageSchemaFile = new URL(
  "./checkout-storage-vm-archive-lineage.sql",
  import.meta.url,
);
const checkoutBindingSchemaFile = new URL(
  "./checkout-storage-bindings.sql",
  import.meta.url,
);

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

function configureDurability(database: Database.Database): void {
  const mode = database.pragma("journal_mode = WAL", { simple: true });
  database.pragma("synchronous = FULL");
  if (mode !== "wal") throw new Error("SQLite WAL mode unavailable");
  const lockMode = database.pragma("locking_mode = EXCLUSIVE", {
    simple: true,
  });
  if (lockMode !== "exclusive")
    throw new Error("SQLite exclusive locking unavailable");
}

function assertCurrentSchema(
  database: Database.Database,
  version = storageSchemaVersion,
): void {
  const userVersion = Number(database.pragma("user_version", { simple: true }));
  if (userVersion !== version)
    throw new Error(`Unsupported schema version ${String(userVersion)}`);
  let row: { singleton: bigint } | undefined;
  try {
    row = database
      .prepare(
        "SELECT singleton, paused, disk_state, recovery_json, version FROM system_maintenance WHERE singleton=1",
      )
      .get() as { singleton: bigint } | undefined;
  } catch {
    throw new Error("Storage database has an unknown non-empty structure");
  }
  if (row?.singleton !== 1n)
    throw new Error("Storage database has an unknown non-empty structure");
  if (
    version >= 7 &&
    !database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'checkout_storage_versions'",
      )
      .get()
  )
    throw new Error("Storage database has no Checkout Storage schema");
  if (
    version >= 8 &&
    !database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'checkout_storage_archive_targets'",
      )
      .get()
  )
    throw new Error("Storage database has no Checkout Archive queue schema");
  if (
    version >= 9 &&
    !database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkout_storage_system_lineages'",
      )
      .get()
  )
    throw new Error("Storage database has no Checkout archive lineage schema");
  if (
    version >= 10 &&
    !database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkout_storage_registry_reclaim_grants'",
      )
      .get()
  )
    throw new Error("Storage database has no Checkout Registry reclaim schema");
  if (
    version >= 11 &&
    !database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkout_storage_local_evictions'",
      )
      .get()
  )
    throw new Error("Storage database has no Checkout local eviction schema");
  if (
    version >= 12 &&
    Number(
      database
        .prepare(
          "SELECT COUNT(*) n FROM sqlite_schema WHERE type='table' AND name IN ('checkout_storage_registry_delete_intents','checkout_storage_staged_replicas')",
        )
        .pluck()
        .get(),
    ) !== 2
  )
    throw new Error(
      "Storage database has no Checkout stage/reclaim intent schema",
    );
  if (
    version >= 13 &&
    !database
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='checkout_storage_vm_archive_lineages'",
      )
      .get()
  )
    throw new Error("Storage database has no VM archive lineage schema");
}

async function open(): Promise<void> {
  const connection = new Database(dbPath, { timeout: 5000 });
  db = connection;
  connection.defaultSafeIntegers(true);
  connection.function(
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
  // The original return transaction invokes the same pure Storage planner as the
  // explicit ledger port. No native IO occurs inside SQLite.
  connection.function(
    "hitchlet_capture_plan",
    (disks, retention, fence, retain, checkoutId) => {
      const plan = planStorageCapture(
        CheckoutDiskSetSchema.parse(JSON.parse(String(disks))),
        RetentionIntentSchema.parse(JSON.parse(String(retention))),
        CheckoutOperationFenceSchema.parse(JSON.parse(String(fence))),
        retain === 1 || retain === 1n,
        typeof checkoutId === "string" ? checkoutId : undefined,
        randomUUID,
      );
      if (!plan)
        throw new Error("Storage capture has no retained disk selection");
      return JSON.stringify(plan);
    },
  );
  connection.pragma("foreign_keys = ON");
  connection.pragma("busy_timeout = 5000");
  const sqliteVersion = connection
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
  const objects = Number(
    connection
      .prepare("SELECT count(*) AS count FROM sqlite_schema")
      .pluck()
      .get(),
  );
  if (objects === 0) {
    if (Number(connection.pragma("user_version", { simple: true })) !== 0)
      throw new Error("Storage database has metadata without a schema");
    initializing = true;
    configureDurability(connection);
    const schema = await readFile(schemaFile, "utf8");
    const networks = await readFile(networkSchemaFile, "utf8");
    const projects = await readFile(projectSchemaFile, "utf8");
    const admission = await readFile(admissionSchemaFile, "utf8");
    const endpoints = await readFile(endpointsSchemaFile, "utf8");
    const checkout = await readFile(checkoutSchemaFile, "utf8");
    const checkoutBindings = await readFile(checkoutBindingSchemaFile, "utf8");
    const checkoutArchive = await readFile(checkoutArchiveSchemaFile, "utf8");
    const checkoutLineage = await readFile(checkoutLineageSchemaFile, "utf8");
    const checkoutRegistryReclaim = await readFile(
      checkoutRegistryReclaimSchemaFile,
      "utf8",
    );
    const checkoutLocalEviction = await readFile(
      checkoutLocalEvictionSchemaFile,
      "utf8",
    );
    const checkoutRegistryDeleteIntent = await readFile(
      checkoutRegistryDeleteIntentFile,
      "utf8",
    );
    const checkoutStaging = await readFile(checkoutStagingSchemaFile, "utf8");
    const checkoutVmArchiveLineage = await readFile(
      checkoutVmArchiveLineageSchemaFile,
      "utf8",
    );
    connection
      .transaction(() => {
        connection.exec(schema);
        connection.exec(networks);
        connection.exec(projects);
        connection.exec(admission);
        connection.exec(endpoints);
        connection.exec(checkout);
        connection.exec(checkoutBindings);
        connection.exec(checkoutArchive);
        connection.exec(checkoutLineage);
        connection.exec(checkoutRegistryReclaim);
        connection.exec(checkoutLocalEviction);
        connection.exec(checkoutRegistryDeleteIntent);
        connection.exec(checkoutStaging);
        connection.exec(checkoutVmArchiveLineage);
        connection.pragma("user_version = 13");
        assertCurrentSchema(connection);
      })
      .immediate();
  } else {
    // Upgrade the original ledger without rewriting any Ticket or execution plan.
    if (
      Number(connection.pragma("user_version", { simple: true })) === 1 &&
      connection
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='runtime_identities'",
        )
        .get()
    )
      connection
        .transaction(() => {
          connection.exec(`
          ALTER TABLE runtime_identities ADD COLUMN engine_storage_json TEXT
            CHECK (engine_storage_json IS NULL OR json_valid(engine_storage_json));
          DROP TRIGGER runtime_identity_no_update;
          CREATE TRIGGER runtime_identity_no_update
            BEFORE UPDATE OF id,backend_kind,native_kind,native_id,created_at_ms ON runtime_identities
            BEGIN SELECT RAISE(ABORT, 'runtime identity is immutable'); END;
          PRAGMA user_version = 2;
        `);
        })
        .immediate();
    if (Number(connection.pragma("user_version", { simple: true })) === 2) {
      assertCurrentSchema(connection, 2);
      const networks = await readFile(networkSchemaFile, "utf8");
      connection.transaction(() => connection.exec(networks)).immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 3) {
      assertCurrentSchema(connection, 3);
      const projects = await readFile(projectSchemaFile, "utf8");
      connection.transaction(() => connection.exec(projects)).immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 4) {
      assertCurrentSchema(connection, 4);
      const admission = await readFile(admissionSchemaFile, "utf8");
      connection.transaction(() => connection.exec(admission)).immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 5) {
      assertCurrentSchema(connection, 5);
      const endpoints = await readFile(endpointsSchemaFile, "utf8");
      connection.transaction(() => connection.exec(endpoints)).immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 6) {
      assertCurrentSchema(connection, 6);
      const checkout = await readFile(checkoutSchemaFile, "utf8");
      const checkoutBindings = await readFile(
        checkoutBindingSchemaFile,
        "utf8",
      );
      connection
        .transaction(() => {
          connection.exec(checkout);
          connection.exec(checkoutBindings);
          connection.pragma("user_version = 7");
        })
        .immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 7) {
      assertCurrentSchema(connection, 7);
      const archive = await readFile(checkoutArchiveSchemaFile, "utf8");
      connection
        .transaction(() => {
          connection.exec(archive);
          connection.pragma("user_version = 8");
        })
        .immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 8) {
      assertCurrentSchema(connection, 8);
      const lineage = await readFile(checkoutLineageSchemaFile, "utf8");
      connection
        .transaction(() => {
          connection.exec(lineage);
          connection.pragma("user_version = 9");
        })
        .immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 9) {
      assertCurrentSchema(connection, 9);
      const registryReclaim = await readFile(
        checkoutRegistryReclaimSchemaFile,
        "utf8",
      );
      connection
        .transaction(() => {
          connection.exec(registryReclaim);
          connection.pragma("user_version = 10");
        })
        .immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 10) {
      assertCurrentSchema(connection, 10);
      const localEviction = await readFile(
        checkoutLocalEvictionSchemaFile,
        "utf8",
      );
      connection
        .transaction(() => {
          connection.exec(localEviction);
          connection.pragma("user_version = 11");
        })
        .immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 11) {
      assertCurrentSchema(connection, 11);
      const intents = await readFile(checkoutRegistryDeleteIntentFile, "utf8"),
        staging = await readFile(checkoutStagingSchemaFile, "utf8");
      connection
        .transaction(() => {
          connection.exec(intents);
          connection.exec(staging);
          connection.pragma("user_version = 12");
        })
        .immediate();
    }
    if (Number(connection.pragma("user_version", { simple: true })) === 12) {
      assertCurrentSchema(connection, 12);
      const vmArchiveLineage = await readFile(
        checkoutVmArchiveLineageSchemaFile,
        "utf8",
      );
      connection
        .transaction(() => {
          connection.exec(vmArchiveLineage);
          connection.pragma("user_version = 13");
        })
        .immediate();
    }
    assertCurrentSchema(connection);
    configureDurability(connection);
  }
  // Old controller HTTP content streams cannot survive this worker's exclusive ledger ownership.
  connection
    .transaction(() =>
      connection.exec("DELETE FROM checkout_storage_local_content_pins"),
    )
    .immediate();
  const fk = connection.pragma("foreign_keys", { simple: true });
  const sync = connection.pragma("synchronous", { simple: true });
  if ((fk !== 1 && fk !== 1n) || (sync !== 2 && sync !== 2n))
    throw new Error("SQLite durability configuration mismatch");
  // Acquire and retain SQLite's exclusive lock before accepting requests.
  connection.exec("BEGIN EXCLUSIVE; SELECT 1 FROM system_maintenance; COMMIT;");
  initializing = false;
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
    if (initializing)
      await writeFile(
        join(dirname(dbPath), "maintenance-state.json"),
        JSON.stringify({
          state: "initialization_failed",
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
