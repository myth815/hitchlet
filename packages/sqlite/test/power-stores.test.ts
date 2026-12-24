import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import type { Storage } from "../src/index.js";
import type { SqlValue } from "../src/protocol.js";
import { SQLiteAllocationPower } from "../src/execution/allocation-power.js";
import { SQLiteSmartPlugStore } from "../src/inventory/smart-plug-store.js";
import { SQLiteEnergyStore } from "../src/maintenance/energy-store.js";

const databases: Database.Database[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

/** Provides the SQLite query surface used by the power adapters. */
function memoryStorage(database: Database.Database): Storage {
  return {
    async run(sql: string, params: readonly SqlValue[] = []) {
      const result = database.prepare(sql).run(...params);
      return {
        changes: BigInt(result.changes),
        lastInsertRowid: BigInt(result.lastInsertRowid),
      };
    },
    async get<T = Record<string, SqlValue>>(
      sql: string,
      params: readonly SqlValue[] = [],
    ) {
      return database.prepare(sql).get(...params) as T | undefined;
    },
    async all<T = Record<string, SqlValue>>(
      sql: string,
      params: readonly SqlValue[] = [],
    ) {
      return database.prepare(sql).all(...params) as T[];
    },
    async batchTransaction() {
      throw new Error("Transaction is unused in this adapter test");
    },
    async commitFoundationTicket() {
      throw new Error("Foundation is unused in this adapter test");
    },
    async backup() {
      throw new Error("Backup is unused in this adapter test");
    },
    async check() {
      throw new Error("Check is unused in this adapter test");
    },
    async close() {
      throw new Error("Close is unused in this adapter test");
    },
  };
}

function operationsStorage(): {
  database: Database.Database;
  storage: Storage;
} {
  const database = new Database(":memory:");
  databases.push(database);
  database.defaultSafeIntegers(true);
  database.exec(`
    CREATE TABLE operations (
      id TEXT PRIMARY KEY,
      allocation_id TEXT,
      kind TEXT NOT NULL,
      state TEXT NOT NULL,
      step_key TEXT NOT NULL,
      deadline_ms INTEGER,
      intent_json TEXT NOT NULL
    );
  `);
  return { database, storage: memoryStorage(database) };
}

const identity = {
  installationId: "installation",
  runtimeIdentityId: "runtime",
  connectionRevisionId: "revision",
  allocationId: "allocation",
  generation: 1,
  operationId: "provision",
  controlVersion: 1,
  purpose: "tenant",
};

it("maps pending instance power operations to validated business facts", async () => {
  const { database, storage } = operationsStorage();
  database
    .prepare(
      "INSERT INTO operations(id,allocation_id,kind,state,step_key,deadline_ms,intent_json) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      "op",
      "allocation",
      "environment.power",
      "running",
      "shutdown",
      1234,
      JSON.stringify({
        action: "shutdown",
        identity,
        nativeIds: ["native-1"],
      }),
    );
  database
    .prepare(
      "INSERT INTO operations(id,allocation_id,kind,state,step_key,deadline_ms,intent_json) VALUES(?,?,?,?,?,?,?)",
    )
    .run(
      "ignored",
      "allocation",
      "environment.power",
      "succeeded",
      "shutdown",
      1234,
      JSON.stringify({
        action: "shutdown",
        identity,
        nativeIds: ["native-1"],
      }),
    );
  const pending = await new SQLiteAllocationPower(storage).unresolved();
  expect(pending).toEqual([
    {
      id: "op",
      allocationId: "allocation",
      action: "shutdown",
      deadlineMs: 1234,
      identity,
      nativeIds: ["native-1"],
    },
  ]);
  expect(Object.keys(pending[0]!).sort()).toEqual([
    "action",
    "allocationId",
    "deadlineMs",
    "id",
    "identity",
    "nativeIds",
  ]);
});

it("rejects pending instance power intent with invalid business fields", async () => {
  const { database, storage } = operationsStorage();
  const insert = database.prepare(
    "INSERT INTO operations(id,allocation_id,kind,state,step_key,deadline_ms,intent_json) VALUES(?,?,?,?,?,?,?)",
  );
  insert.run(
    "op",
    "allocation",
    "environment.power",
    "running",
    "shutdown",
    1234,
    JSON.stringify({ action: "destroy", identity, nativeIds: ["native-1"] }),
  );
  await expect(
    new SQLiteAllocationPower(storage).unresolved(),
  ).rejects.toThrow();
  database.exec("DELETE FROM operations");
  insert.run(
    "op",
    "allocation",
    "environment.power",
    "running",
    "shutdown",
    1234,
    JSON.stringify({ action: "shutdown", identity, nativeIds: [] }),
  );
  await expect(
    new SQLiteAllocationPower(storage).unresolved(),
  ).rejects.toThrow();
});

it("maps smart plug peer rows to parsed interfaces and numeric observations", async () => {
  const database = new Database(":memory:");
  databases.push(database);
  database.defaultSafeIntegers(true);
  const interfaceRecord = {
    name: "eth0",
    macAddress: "aa:bb:cc:dd:ee:ff",
    address: "192.168.1.10",
    prefix: 24,
  };
  const storage: Storage = {
    ...memoryStorage(database),
    async all<T>(sql: string, params: readonly SqlValue[] = []) {
      if (sql.includes("FROM machines m JOIN host_enrollments e"))
        return [
          {
            id: "enrollment",
            name: "sender",
            interfaces: JSON.stringify([interfaceRecord]),
            seen: 42n,
          },
        ] as T[];
      return memoryStorage(database).all<T>(sql, params);
    },
  };
  await expect(
    new SQLiteSmartPlugStore(storage).peers("local", "excluded"),
  ).resolves.toEqual([
    {
      id: "enrollment",
      name: "sender",
      seenAtMs: 42,
      interfaces: [interfaceRecord],
    },
  ]);
});

it("maps HostPowerStore plug reads and retirement to the smart plug adapter", async () => {
  const plug = {
    peripheralId: "plug",
    siteId: "local",
    deviceId: "device",
    provider: "xiaomi",
    model: "model",
    metered: true,
    name: "office",
    address: "192.168.1.20",
    secretRef: "secret",
    fingerprint: "fingerprint",
    revision: 2,
    watts: 5,
    on: true,
    status: "verified",
    lastSeen: 100,
    machineId: "machine",
    machineName: "host",
    bindingId: "binding",
    pendingOperationId: null,
  };
  const releases: {
    sql: string;
    params: readonly SqlValue[] | undefined;
  }[] = [];
  const database = new Database(":memory:");
  databases.push(database);
  const storage: Storage = {
    ...memoryStorage(database),
    async get<T>(sql: string, params: readonly SqlValue[] = []) {
      if (sql.includes("FROM smart_plugs p") && params[0] === "plug")
        return { data: JSON.stringify(plug) } as T;
      return undefined;
    },
    async run(sql: string, params: readonly SqlValue[] = []) {
      releases.push({ sql, params });
      return { changes: 0n, lastInsertRowid: 0n };
    },
  };
  const store = new SQLiteEnergyStore(storage);
  await expect(store.getPlug("plug")).resolves.toEqual(plug);
  await store.releaseRetiredPlug("machine");
  expect(releases).toEqual([
    {
      sql: expect.stringContaining("DELETE FROM machine_plug_bindings"),
      params: ["machine"],
    },
  ]);
});
