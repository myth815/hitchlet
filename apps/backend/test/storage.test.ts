import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import {
  openStorage,
  openStorageWithWorker,
  StorageError,
} from "@hitchlet/sqlite";
import type { Storage } from "@hitchlet/sqlite";

const dirs: string[] = [];
const opened: Storage[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-storage-"));
  dirs.push(dir);
  const storage = await openStorage(dir);
  opened.push(storage);
  return { dir, storage };
}
async function emptyDir() {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-storage-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(
    opened.splice(0).map((storage) => storage.close().catch(() => undefined)),
  );
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("SQLite storage worker", () => {
  it("initializes the single schema, is idempotent on restart, and uses the fixed driver baseline", async () => {
    const { dir, storage } = await fixture();
    const tables = await storage.all<{ name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    expect(tables).toHaveLength(64);
    for (const name of [
      "system_profile_samples",
      "lease_profile_samples",
      "lease_remote_services",
      "lease_profile_events",
      "lease_profile_retired_events",
      "public_cloud_accounts",
    ])
      expect(tables).toContainEqual({ name });
    expect(tables).not.toContainEqual({ name: "agent_boots" });
    expect(tables).not.toContainEqual({ name: "source_artifacts" });
    expect(tables).not.toContainEqual({ name: "schema_migrations" });
    expect(await storage.get("PRAGMA user_version")).toEqual({
      user_version: 1n,
    });
    expect(await storage.all("SELECT * FROM system_maintenance")).toEqual([
      {
        singleton: 1n,
        paused: 0n,
        disk_state: "healthy",
        disk_json: "{}",
        runtime_disks_json: "{}",
        transports_json: "{}",
        recovery_json: null,
        reason: "",
        version: 1n,
        updated_at_ms: 0n,
      },
    ]);
    const version = await storage.get<{ version: string }>(
      "SELECT sqlite_version() AS version",
    );
    expect(version?.version).toMatch(/^3\.(5[1-9]|[6-9]\d)\.\d/);
    await storage.close();
    const restarted = await openStorage(dir);
    opened.push(restarted);
    expect(
      await restarted.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
      ),
    ).toBeUndefined();
    expect(await restarted.get("PRAGMA user_version")).toEqual({
      user_version: 1n,
    });
  });

  it("enforces foreign keys, immutable rows, and active grant cleanup guards", async () => {
    const { storage } = await fixture();
    await expect(
      storage.run(
        "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES ('cred','missing','pref','hash','[]',1)",
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO storage_profiles(id,name,created_at_ms) VALUES ('p','P',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO storage_profile_revisions(id,profile_id,revision,kind,config_json,created_at_ms) VALUES ('r','p',1,'nfs','{}',1)",
      },
    ]);
    await expect(
      storage.run(
        "UPDATE storage_profile_revisions SET config_json='{}' WHERE id='r'",
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO consumers(id,name,kind,authorization_json,quota_json,created_at_ms) VALUES ('c','C','agent','{}','{}',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO images(id,name,created_at_ms) VALUES ('i','I',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms) VALUES ('iv','i','1','{}',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO network_profiles(id,name,created_at_ms) VALUES ('np','NP',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) VALUES ('nr','np',1,'{}',1)",
      },
      {
        kind: "run",
        sql: "INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,created_at_ms,queue_deadline_ms) VALUES ('t','c','iv','nr','{}',?, '{}',1,1,0,1,2)",
        params: ["a".repeat(64)],
      },
      {
        kind: "run",
        sql: "INSERT INTO ticket_storage_grants(id,ticket_id,storage_profile_revision_id,authorized_subpath,mount_path,mode,created_at_ms) VALUES ('g','t','r','/data','/data','read_write',1)",
      },
    ]);
    await expect(
      storage.run("DELETE FROM ticket_storage_grants WHERE id='g'"),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
  });

  it("rolls back partial batches and failed compare-and-swap updates", async () => {
    const { storage } = await fixture();
    await storage.run(
      "INSERT INTO images(id,name,created_at_ms) VALUES ('i','I',1)",
    );
    await expect(
      storage.batchTransaction([
        {
          kind: "run",
          sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms) VALUES ('v','i','1','{}',1)",
        },
        {
          kind: "run",
          sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms) VALUES ('v2','missing','1','{}',1)",
        },
      ]),
    ).rejects.toBeInstanceOf(StorageError);
    expect(
      await storage.get("SELECT id FROM image_versions WHERE id='v'"),
    ).toBeUndefined();
    await expect(
      storage.batchTransaction([
        {
          kind: "run",
          sql: "UPDATE images SET description='changed' WHERE id='i'",
        },
        {
          kind: "run",
          sql: "UPDATE images SET description='lost' WHERE id='i' AND rowid=99",
          expectChanges: 1,
        },
      ]),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    expect(
      await storage.get("SELECT description FROM images WHERE id='i'"),
    ).toMatchObject({ description: "" });
  });

  it("rejects a second active controller and releases exclusivity on close", async () => {
    const { dir, storage } = await fixture();
    await expect(openStorage(dir)).rejects.toMatchObject({
      code: "STORAGE_OPEN_FAILED",
    });
    await storage.close();
    const second = await openStorage(dir);
    opened.push(second);
    // After the new owner closes, another worker can acquire the ledger.
    await Promise.all([second.close(), second.close()]);
    const third = await openStorage(dir);
    opened.push(third);
  }, 10000);

  it("preserves event cursors beyond JavaScript's safe integer range", async () => {
    const { storage } = await fixture();
    const value = "9007199254740993123";
    await storage.run(
      "INSERT INTO events(id,aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES (?, 'ticket','t',1,'test',1,'{}')",
      [BigInt(value)],
    );
    expect(
      await storage.get("SELECT id FROM events WHERE id=?", [BigInt(value)]),
    ).toMatchObject({ id: BigInt(value) });
  });

  it("rejects pending requests when the worker exits unexpectedly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hitchlet-worker-crash-"));
    dirs.push(dir);
    const storage = await openStorageWithWorker(
      dir,
      new URL("./fixtures/crash-worker.mjs", import.meta.url),
    );
    opened.push(storage);
    await expect(storage.get("SELECT 1")).rejects.toMatchObject({
      code: "STORAGE_WORKER_FAILED",
    });
    await expect(storage.get("SELECT 2")).rejects.toMatchObject({
      code: "STORAGE_WORKER_FAILED",
    });
  }, 5000);

  it("ships exactly the single schema source file with matching bytes", async () => {
    const source = await readFile(
      resolve("../../packages/sqlite/src/schema.sql"),
    );
    const built = await readFile(
      resolve("../../packages/sqlite/dist/schema.sql"),
    );
    expect(built.equals(source)).toBe(true);
    await expect(
      stat(resolve("../../packages/sqlite/src/migrations")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      stat(resolve("../../packages/sqlite/dist/migrations")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an unknown non-empty database without modifying it or creating backups", async () => {
    const dir = await emptyDir();
    const file = join(dir, "hitchlet.sqlite");
    const raw = new Database(file);
    raw.exec(
      "PRAGMA user_version = 9; CREATE TABLE foreign_data(id TEXT PRIMARY KEY); INSERT INTO foreign_data VALUES('preserve-me');",
    );
    raw.close();
    const bytes = await readFile(file);

    await expect(openStorage(dir)).rejects.toMatchObject({
      code: "STORAGE_OPEN_FAILED",
    });
    expect((await readFile(file)).equals(bytes)).toBe(true);
    await expect(stat(join(dir, "backups"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const check = new Database(file, { readonly: true });
    try {
      expect(check.prepare("SELECT id FROM foreign_data").all()).toEqual([
        { id: "preserve-me" },
      ]);
      expect(
        check
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name='schema_migrations'",
          )
          .get(),
      ).toBeUndefined();
      expect(check.pragma("user_version", { simple: true })).toBe(9);
    } finally {
      check.close();
    }
  });

  it("rejects a same-version unknown database without modifying it or creating backups", async () => {
    const dir = await emptyDir();
    const file = join(dir, "hitchlet.sqlite");
    const raw = new Database(file);
    raw.exec(
      "PRAGMA user_version = 1; CREATE TABLE foreign_data(id TEXT PRIMARY KEY); INSERT INTO foreign_data VALUES('preserve-me');",
    );
    raw.close();
    const bytes = await readFile(file);

    await expect(openStorage(dir)).rejects.toMatchObject({
      code: "STORAGE_OPEN_FAILED",
    });
    expect((await readFile(file)).equals(bytes)).toBe(true);
    await expect(stat(join(dir, "backups"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const check = new Database(file, { readonly: true });
    try {
      expect(check.prepare("SELECT id FROM foreign_data").all()).toEqual([
        { id: "preserve-me" },
      ]);
      expect(check.pragma("user_version", { simple: true })).toBe(1);
    } finally {
      check.close();
    }
  });

  it("rejects an unsupported historical schema version without rewriting it", async () => {
    const dir = await emptyDir();
    const file = join(dir, "hitchlet.sqlite");
    const raw = new Database(file);
    raw.exec(
      `CREATE TABLE legacy_records(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
       INSERT INTO legacy_records VALUES(50,'historical schema');
       PRAGMA user_version = 50;`,
    );
    raw.close();
    const bytes = await readFile(file);

    await expect(openStorage(dir)).rejects.toMatchObject({
      code: "STORAGE_OPEN_FAILED",
    });
    expect((await readFile(file)).equals(bytes)).toBe(true);
    const check = new Database(file, { readonly: true });
    try {
      expect(
        check.prepare("SELECT id, value FROM legacy_records").all(),
      ).toEqual([{ id: 50, value: "historical schema" }]);
      expect(check.pragma("user_version", { simple: true })).toBe(50);
    } finally {
      check.close();
    }
  });

  it("reopening an initialized ledger preserves business data without reinitializing", async () => {
    const { dir, storage } = await fixture();
    await storage.run(
      "INSERT INTO images(id,name,created_at_ms) VALUES('i','image',1)",
    );
    await storage.close();
    const reopened = await openStorage(dir);
    opened.push(reopened);
    expect(await reopened.all("SELECT id,name FROM images")).toEqual([
      { id: "i", name: "image" },
    ]);
    expect(
      await reopened.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
      ),
    ).toBeUndefined();
    expect(await reopened.get("PRAGMA user_version")).toEqual({
      user_version: 1n,
    });
  });
});
