import Database from "better-sqlite3";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { openStorage, type Storage } from "@hitchlet/sqlite";

const fixtures: { dir: string; storage?: Storage }[] = [];

async function directory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-sqlite-init-"));
  fixtures.push({ dir });
  return dir;
}

async function cleanup(): Promise<void> {
  for (const fixture of fixtures.splice(0)) {
    await fixture.storage?.close().catch(() => undefined);
    await rm(fixture.dir, { recursive: true, force: true });
  }
}

async function keep(storage: Storage): Promise<Storage> {
  const current = fixtures.at(-1);
  if (current) current.storage = storage;
  return storage;
}

it("initializes the complete current schema directly in an empty directory", async () => {
  try {
    const dir = await directory();
    let storage = await keep(await openStorage(dir));
    expect(
      await storage.get<{ count: bigint }>(
        "SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      ),
    ).toEqual({ count: 64n });
    expect(
      await storage.get<{ count: bigint }>(
        "SELECT count(*) AS count FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL",
      ),
    ).toEqual({ count: 42n });
    expect(
      await storage.get<{ count: bigint }>(
        "SELECT count(*) AS count FROM sqlite_schema WHERE type='trigger'",
      ),
    ).toEqual({ count: 42n });
    expect(
      await storage.get<{ count: bigint }>(
        "SELECT count(*) AS count FROM sqlite_schema WHERE type='view'",
      ),
    ).toEqual({ count: 1n });
    expect(
      await storage.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='agent_boots'",
      ),
    ).toBeUndefined();
    expect(
      await storage.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
      ),
    ).toBeUndefined();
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
    expect(await storage.all("PRAGMA foreign_key_check")).toEqual([]);
    await storage.check();
    await storage.run(
      "INSERT INTO images(id,name,created_at_ms) VALUES('i','image',1)",
    );
    await storage.close();

    storage = await keep(await openStorage(dir));
    expect(await storage.all("SELECT id,name FROM images")).toEqual([
      { id: "i", name: "image" },
    ]);
    expect(
      await storage.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'",
      ),
    ).toBeUndefined();
  } finally {
    await cleanup();
  }
});

it("rejects a non-empty unknown database without modifying it", async () => {
  try {
    const dir = await directory();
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
    expect(await readdir(dir)).toEqual(["hitchlet.sqlite"]);
    await expect(stat(join(dir, "backups"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await cleanup();
  }
});

it("rejects a same-version unknown database without modifying it", async () => {
  try {
    const dir = await directory();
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
    const check = new Database(file, { readonly: true });
    try {
      expect(check.prepare("SELECT id FROM foreign_data").all()).toEqual([
        { id: "preserve-me" },
      ]);
      expect(check.pragma("user_version", { simple: true })).toBe(1);
    } finally {
      check.close();
    }
    expect(await readdir(dir)).toEqual(["hitchlet.sqlite"]);
  } finally {
    await cleanup();
  }
});

it("rejects an old unsupported schema version without upgrading it", async () => {
  try {
    const dir = await directory();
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
  } finally {
    await cleanup();
  }
});

it("rolls back the complete schema transaction when initialization fails", async () => {
  const schema = await readFile(resolve("src/schema.sql"), "utf8");
  const raw = new Database(":memory:");
  try {
    expect(() =>
      raw
        .transaction(() => {
          raw.exec(schema);
          raw.exec("INSERT INTO missing_table VALUES(1)");
        })
        .immediate(),
    ).toThrow();
    expect(
      raw.prepare("SELECT count(*) FROM sqlite_schema").pluck().get(),
    ).toBe(0);
    expect(raw.pragma("user_version", { simple: true })).toBe(0);
  } finally {
    raw.close();
  }
});
