import { OperationRecovery } from "@hitchlet/execution-engine";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import { executionCreateJournalPolicy } from "../src/execution/dispatch/execution-registry.js";
import { StorageError, type Storage } from "../src/persistence/index.js";
import type { Statement } from "../src/persistence/protocol.js";

const directories: string[] = [];
const databases: Database.Database[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function fixture(input: {
  phase?: string;
  desiredState?: string;
  controlVersion?: number;
}) {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-integrity-audit-"));
  directories.push(directory);
  const db = new Database(join(directory, "audit.sqlite"));
  databases.push(db);
  db.exec(`
    CREATE TABLE operations (
      id TEXT PRIMARY KEY, allocation_id TEXT, state TEXT, owner_token TEXT,
      version INTEGER, controller_epoch INTEGER, locked_until_ms INTEGER,
      result_json TEXT, updated_at_ms INTEGER, intent_json TEXT, next_check_at_ms INTEGER
    );
    CREATE TABLE allocations (
      id TEXT PRIMARY KEY, ticket_id TEXT, desired_state TEXT, control_version INTEGER,
      actual_resources_json TEXT, observed_state TEXT, version INTEGER, updated_at_ms INTEGER,
      image_validation_id TEXT, cleanup_status TEXT DEFAULT 'pending'
    );
    CREATE TABLE tickets (
      id TEXT PRIMARY KEY, phase TEXT, consumer_id TEXT, version INTEGER DEFAULT 1,
      cleanup_status TEXT DEFAULT 'pending', updated_at_ms INTEGER
    );
    CREATE TABLE image_validations (
      id TEXT PRIMARY KEY, state TEXT, cleanup_status TEXT DEFAULT 'pending',
      checks_json TEXT DEFAULT '{}', version INTEGER DEFAULT 1, updated_at_ms INTEGER
    );
    CREATE TABLE installations (singleton INTEGER PRIMARY KEY, controller_epoch INTEGER);
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_type TEXT, aggregate_id TEXT,
      aggregate_version INTEGER, event_type TEXT, consumer_id TEXT,
      occurred_at_ms INTEGER, payload_json TEXT
    );
  `);
  const receipt = {
    identity: { allocationId: "allocation-1", controlVersion: 7 },
    access: {
      host: "192.0.2.44",
      port: 22,
      username: "hitchlet",
      hostKeyFingerprint: "SHA256:host",
      clientPublicKeyFingerprint: "SHA256:client",
    },
  };
  const actualResources = {
    receipt,
    manifestHash: "manifest-hash",
    objects: [{ id: "vm-1" }],
  };
  db.prepare("INSERT INTO installations VALUES(1, 3)").run();
  db.prepare("INSERT INTO tickets(id,phase,consumer_id) VALUES(?, ?, ?)").run(
    "ticket-1",
    input.phase ?? "ready",
    "consumer-1",
  );
  db.prepare(
    "INSERT INTO allocations(id,ticket_id,desired_state,control_version,actual_resources_json,observed_state,version,updated_at_ms) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "allocation-1",
    "ticket-1",
    input.desiredState ?? "present",
    input.controlVersion ?? 7,
    JSON.stringify(actualResources),
    "running",
    4,
    100,
  );
  db.prepare(
    "INSERT INTO operations(id,allocation_id,state,owner_token,version,controller_epoch,locked_until_ms,result_json,updated_at_ms) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "operation-1",
    "allocation-1",
    "succeeded",
    "audit-token",
    9,
    3,
    Date.now() + 30_000,
    JSON.stringify(receipt),
    100,
  );

  const storage: Storage = {
    async run(sql, params = []) {
      const result = db.prepare(sql).run(...params);
      return {
        changes: BigInt(result.changes),
        lastInsertRowid: BigInt(result.lastInsertRowid),
      };
    },
    async get<T>(sql: string, params = []) {
      return db.prepare(sql).get(...params) as T | undefined;
    },
    async all<T>(sql: string, params = []) {
      return db.prepare(sql).all(...params) as T[];
    },
    async batchTransaction(statements: readonly Statement[]) {
      const transaction = db.transaction(() =>
        statements.map((statement) => {
          const result = db
            .prepare(statement.sql)
            .run(...(statement.params ?? []));
          if (
            statement.kind === "run" &&
            statement.expectChanges !== undefined &&
            result.changes !== statement.expectChanges
          )
            throw new StorageError(
              "STORAGE_CAS_FAILED",
              "Compare-and-swap condition failed",
            );
          return result;
        }),
      );
      return transaction();
    },
    async commitFoundationTicket() {
      throw new Error("Foundation ledger is outside this operation fixture");
    },
    async backup(destination) {
      await db.backup(destination);
    },
    async check() {},
    async close() {
      db.close();
    },
  };
  return {
    db,
    store: new SQLiteOperationStore(storage, executionCreateJournalPolicy),
  };
}

it.each(["ticket", "validation"] as const)(
  "journals a stale attempt without changing the current %s return",
  async (purpose) => {
    const { db, store } = await fixture({
      phase: "releasing",
      desiredState: "absent",
      controlVersion: 8,
    });
    db.prepare("UPDATE operations SET state='running' WHERE id=?").run(
      "operation-1",
    );
    if (purpose === "validation") {
      db.prepare(
        "INSERT INTO image_validations(id,state) VALUES(?,'releasing')",
      ).run("validation-1");
      db.prepare(
        "UPDATE allocations SET ticket_id=NULL,image_validation_id=? WHERE id=?",
      ).run("validation-1", "allocation-1");
    }
    const attempt: Parameters<SQLiteOperationStore["deferOperation"]>[0] = {
      operationId: "operation-1",
      allocationId: "allocation-1",
      ticketId: purpose === "ticket" ? "ticket-1" : null,
      ...(purpose === "validation" ? { validationId: "validation-1" } : {}),
      controlVersion: 7,
      operationVersion: 9,
      token: "audit-token",
      now: 110,
      decision: OperationRecovery.defer(1, 110, "late-provision-result"),
    };
    const aggregate =
      purpose === "ticket"
        ? db.prepare(
            "SELECT cleanup_status,version FROM tickets WHERE id='ticket-1'",
          )
        : db.prepare(
            "SELECT cleanup_status,version FROM image_validations WHERE id='validation-1'",
          );
    const allocation = db.prepare(
      "SELECT cleanup_status,version FROM allocations WHERE id='allocation-1'",
    );
    await store.deferOperation(attempt);
    expect(aggregate.get()).toEqual({ cleanup_status: "pending", version: 1 });
    expect(allocation.get()).toEqual({ cleanup_status: "pending", version: 4 });
    expect(
      db
        .prepare(
          "SELECT state,version,json_extract(result_json,'$.diagnostic') AS diagnostic FROM operations WHERE id='operation-1'",
        )
        .get(),
    ).toEqual({
      state: "unknown",
      version: 10,
      diagnostic: "late-provision-result",
    });

    db.prepare(
      "UPDATE operations SET state='running',owner_token=? WHERE id=?",
    ).run("current-owner", "operation-1");
    await store.deferOperation({
      ...attempt,
      operationVersion: 10,
      token: "current-owner",
      controlVersion: 8,
    });
    expect(aggregate.get()).toEqual({ cleanup_status: "blocked", version: 2 });
    expect(allocation.get()).toEqual({ cleanup_status: "blocked", version: 5 });
  },
);

it.each([undefined, 41001])(
  "refreshes both ready receipt snapshots atomically after endpoint verification (port %s)",
  async (port) => {
    const { db, store } = await fixture({});
    expect(
      await store.recordIntegrityAudit({
        operationId: "operation-1",
        allocationId: "allocation-1",
        ticketId: "ticket-1",
        token: "audit-token",
        operationVersion: 9,
        controlVersion: 7,
        epoch: 3,
        now: 200,
        state: "healthy",
        endpointHost: "192.0.2.45",
        ...(port !== undefined ? { endpointPort: port } : {}),
      }),
    ).toBe(true);

    const operation = db
      .prepare("SELECT result_json FROM operations WHERE id='operation-1'")
      .get() as { result_json: string };
    const allocation = db
      .prepare(
        "SELECT actual_resources_json FROM allocations WHERE id='allocation-1'",
      )
      .get() as { actual_resources_json: string };
    expect(JSON.parse(operation.result_json)).toMatchObject({
      access: { host: "192.0.2.45", port: port ?? 22 },
      integrity: { state: "healthy" },
    });
    expect(JSON.parse(allocation.actual_resources_json)).toMatchObject({
      receipt: {
        access: {
          host: "192.0.2.45",
          port: port ?? 22,
          username: "hitchlet",
          hostKeyFingerprint: "SHA256:host",
          clientPublicKeyFingerprint: "SHA256:client",
        },
      },
      manifestHash: "manifest-hash",
      objects: [{ id: "vm-1" }],
    });
  },
);

it("rejects endpoint refresh after control-version change or release begins", async () => {
  for (const fence of [
    { controlVersion: 8 },
    { phase: "releasing", desiredState: "absent" },
  ]) {
    const { db, store } = await fixture(fence);
    expect(
      await store.recordIntegrityAudit({
        operationId: "operation-1",
        allocationId: "allocation-1",
        ticketId: "ticket-1",
        token: "audit-token",
        operationVersion: 9,
        controlVersion: 7,
        epoch: 3,
        now: 200,
        state: "healthy",
        endpointHost: "192.0.2.45",
        endpointPort: 41002,
      }),
    ).toBe(false);
    const allocation = db
      .prepare(
        "SELECT actual_resources_json,observed_state FROM allocations WHERE id='allocation-1'",
      )
      .get() as { actual_resources_json: string; observed_state: string };
    expect(
      JSON.parse(allocation.actual_resources_json).receipt.access.host,
    ).toBe("192.0.2.44");
    expect(allocation.observed_state).toBe("running");
    expect(db.prepare("SELECT * FROM events").all()).toHaveLength(0);
  }
});

it("journals unknown and recovery transitions once, retaining the unknown cause", async () => {
  const { db, store } = await fixture({});
  expect(
    await store.recordIntegrityAudit({
      operationId: "operation-1",
      allocationId: "allocation-1",
      ticketId: "ticket-1",
      token: "audit-token",
      operationVersion: 9,
      controlVersion: 7,
      epoch: 3,
      now: 200,
      state: "unknown",
      reason: "ssh_verification_failed",
    }),
  ).toBe(true);
  db.prepare(
    "UPDATE operations SET owner_token='audit-token-2',locked_until_ms=? WHERE id=?",
  ).run(Date.now() + 30_000, "operation-1");
  expect(
    await store.recordIntegrityAudit({
      operationId: "operation-1",
      allocationId: "allocation-1",
      ticketId: "ticket-1",
      token: "audit-token-2",
      operationVersion: 10,
      controlVersion: 7,
      epoch: 3,
      now: 300,
      state: "unknown",
      reason: "ssh_verification_failed",
    }),
  ).toBe(true);
  db.prepare(
    "UPDATE operations SET owner_token='audit-token-3',locked_until_ms=? WHERE id=?",
  ).run(Date.now() + 30_000, "operation-1");
  expect(
    await store.recordIntegrityAudit({
      operationId: "operation-1",
      allocationId: "allocation-1",
      ticketId: "ticket-1",
      token: "audit-token-3",
      operationVersion: 11,
      controlVersion: 7,
      epoch: 3,
      now: 400,
      state: "healthy",
    }),
  ).toBe(true);
  const events = db
    .prepare(
      "SELECT aggregate_type,aggregate_id,event_type,consumer_id,payload_json FROM events ORDER BY id",
    )
    .all() as Array<Record<string, string>>;
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({
    aggregate_type: "ticket",
    aggregate_id: "ticket-1",
    event_type: "allocation.observation_unknown",
    consumer_id: "consumer-1",
  });
  expect(JSON.parse(events[0]!.payload_json!)).toMatchObject({
    allocationId: "allocation-1",
    operationId: "operation-1",
    reason: "ssh_verification_failed",
  });
  expect(events[1]!.event_type).toBe("allocation.observation_recovered");
  expect(JSON.parse(events[1]!.payload_json!)).toMatchObject({
    allocationId: "allocation-1",
    operationId: "operation-1",
  });
  expect(JSON.parse(events[0]!.payload_json!).reason).toBe(
    "ssh_verification_failed",
  );
});

it("does not expose unsafe reasons in events or emit an event after a CAS miss", async () => {
  const { db, store } = await fixture({});
  expect(
    await store.recordIntegrityAudit({
      operationId: "operation-1",
      allocationId: "allocation-1",
      ticketId: "ticket-1",
      token: "audit-token",
      operationVersion: 9,
      controlVersion: 7,
      epoch: 3,
      now: 200,
      state: "unknown",
      reason: "raw-secret-value E:/private/path",
    }),
  ).toBe(true);
  const safeEvent = db.prepare("SELECT payload_json FROM events").get() as {
    payload_json: string;
  };
  expect(safeEvent.payload_json).not.toContain("raw-secret-value");
  expect(JSON.parse(safeEvent.payload_json).reason).toBe(
    "integrity_observation_failed",
  );

  const cas = await fixture({});
  expect(
    await cas.store.recordIntegrityAudit({
      operationId: "operation-1",
      allocationId: "allocation-1",
      ticketId: "ticket-1",
      token: "wrong-token",
      operationVersion: 9,
      controlVersion: 7,
      epoch: 3,
      now: 200,
      state: "unknown",
      reason: "raw-secret-value",
    }),
  ).toBe(false);
  expect(cas.db.prepare("SELECT * FROM events").all()).toHaveLength(0);
});
