import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openStorage, SQLiteInstallationStore } from "@hitchlet/sqlite";

it("opens a migrated database through the standalone SQLite adapter", async () => {
  const directory: string = await mkdtemp(
    join(tmpdir(), "hitchlet-sqlite-package-"),
  );
  try {
    const storage = await openStorage(directory);
    try {
      const installations: SQLiteInstallationStore =
        new SQLiteInstallationStore(storage);
      expect(await installations.read()).toBeUndefined();
      await storage.run(
        "INSERT INTO installations(singleton, installation_id, created_at_ms) VALUES(1, ?, 0)",
        ["fixture-installation"],
      );
      await installations.advanceControllerEpoch();
      expect(await installations.read()).toEqual({
        installationId: "fixture-installation",
        controllerEpoch: 2n,
      });
    } finally {
      await storage.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
