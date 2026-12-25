import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { SQLiteArtifactSourceStore } from "@hitchlet/sqlite/images";
import type { ArtifactSourceRecord } from "@hitchlet/images";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";

test("bootstraps the bundled Registry once and retains an administrator's replacement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-bundled-registry-"));
  const db = await openStorage(directory);
  try {
    const config = loadConfig({
      DATA_DIR: directory,
      HITCHLET_OCI_REGISTRY_ORIGIN: "http://127.0.0.1:5000",
    });
    const store = new SQLiteArtifactSourceStore(db);
    const start = async () => {
      const app = await buildApp(config, { storage: db });
      try {
        await app.ready();
        return await store.find("registry");
      } finally {
        await app.close();
      }
    };
    const initial = await start();
    expect(initial?.source).toMatchObject({
      origin: config.HITCHLET_OCI_REGISTRY_ORIGIN,
      version: 1,
    });
    const replacement = {
      ...initial!,
      source: {
        ...initial!.source,
        origin: "https://registry.example",
        version: 2,
      },
    };
    expect(await store.save(replacement, 1)).toBe(true);
    expect(await start()).toEqual(replacement);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persists Registry artifact source settings on a fresh ledger and fences connection edits", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hitchlet-source-"));
  let db: Storage | undefined;
  try {
    db = await openStorage(temporary);
    expect(
      await db.get(
        "SELECT name FROM sqlite_schema WHERE name = 'artifact_sources'",
      ),
    ).toBeDefined();
    expect(
      await db.get(
        "SELECT name FROM sqlite_schema WHERE name = 'source_artifacts'",
      ),
    ).toBeUndefined();

    let store = new SQLiteArtifactSourceStore(db);
    expect(await store.find("ghcr")).toBeUndefined();
    expect(await store.find("registry")).toBeUndefined();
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
    expect(await store.find("registry")).toEqual(saved);
    expect(await store.save(updated, 1)).toBe(true);
    expect(await store.save(saved, 1)).toBe(false);
    await db.close();
    db = undefined;

    db = await openStorage(temporary);
    store = new SQLiteArtifactSourceStore(db);
    expect(await store.find("registry")).toEqual(updated);
  } finally {
    await db?.close();
    await rm(temporary, { recursive: true, force: true });
  }
});
