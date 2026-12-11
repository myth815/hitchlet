import { beforeEnergy } from "./ledger-before-energy.js";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { SQLiteArtifactSourceStore } from "@hitchlet/sqlite/images";
import type { ArtifactSourceRecord } from "@hitchlet/images";

test("upgrades an existing catalogue to Registry settings only and fences connection edits", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hitchlet-source-"));
  let db: Storage | undefined;
  try {
    db = await openStorage(temporary);
    const legacy: ArtifactSourceRecord = {
      source: {
        id: "ghcr",
        name: "GHCR",
        origin: "https://ghcr.io",
        cacheOrigin: "http://127.0.0.1:4000",
        hasCredential: true,
        version: 1,
      },
      credentialRef: "fixture:old-credential",
    };
    expect(await new SQLiteArtifactSourceStore(db).save(legacy, 0)).toBe(true);
    await db.run(
      "CREATE TABLE source_artifacts (repository TEXT PRIMARY KEY, metadata TEXT NOT NULL)",
    );
    await db.run("INSERT INTO source_artifacts VALUES (?, ?)", [
      "example/probe",
      "{}",
    ]);
    await db.batchTransaction([
      { kind: "run", sql: "DROP TRIGGER retiring_machine_cannot_admit" },
      { kind: "run", sql: "DROP TRIGGER retiring_machine_cannot_add_node" },
      { kind: "run", sql: "DROP TRIGGER active_native_runtime_unique" },
      { kind: "run", sql: "DROP INDEX nodes_runtime_membership" },
      { kind: "run", sql: "DROP TABLE host_retirements" },
      { kind: "run", sql: "DROP TABLE system_profile_samples" },
      { kind: "run", sql: "DROP TABLE system_profiles" },
      { kind: "run", sql: "DROP TABLE lease_profile_retired_events" },
      { kind: "run", sql: "DROP TABLE lease_profile_events" },
      { kind: "run", sql: "DROP TABLE lease_profile_samples" },
      { kind: "run", sql: "DROP TABLE lease_profiles" },
      {
        kind: "run",
        sql: "ALTER TABLE host_enrollments ADD COLUMN error TEXT CHECK (error IN ('bootstrap_failed','ssh_unreachable'))",
      },
      {
        kind: "run",
        sql: "ALTER TABLE host_enrollments ADD COLUMN display_name TEXT",
      },
      {
        kind: "run",
        sql: "ALTER TABLE installations DROP COLUMN controller_origin",
      },
      ...beforeEnergy.map((sql) => ({ kind: "run" as const, sql })),
      { kind: "run", sql: "DELETE FROM schema_migrations WHERE version >= 22" },
    ]);
    await db.close();

    db = await openStorage(temporary);
    expect(
      await db.get(
        "SELECT name FROM sqlite_schema WHERE name = 'source_artifacts'",
      ),
    ).toBeUndefined();
    const store = new SQLiteArtifactSourceStore(db);
    expect(await store.find("ghcr")).toBeUndefined();
    expect(await store.find("registry")).toBeUndefined();
    expect(await readdir(join(temporary, "backups"))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^upgrade-\d+-v21\.sqlite$/u),
      ]),
    );
    const saved: ArtifactSourceRecord = {
      source: {
        id: "registry",
        name: "Registry",
        origin: "http://127.0.0.1:15000",
        cacheOrigin: null,
        hasCredential: true,
        version: 1,
      },
      credentialRef: "fixture:new-credential",
    };
    const updated: ArtifactSourceRecord = {
      ...saved,
      source: {
        ...saved.source,
        origin: "https://registry.example",
        version: 2,
      },
    };
    expect(await store.save(saved, 0)).toBe(true);
    expect(await store.save(updated, 1)).toBe(true);
    expect(await store.save(saved, 1)).toBe(false);
    await db.close();

    db = await openStorage(temporary);
    expect(await new SQLiteArtifactSourceStore(db).find("registry")).toEqual(
      updated,
    );
  } finally {
    await db?.close();
    await rm(temporary, { recursive: true, force: true });
  }
});
