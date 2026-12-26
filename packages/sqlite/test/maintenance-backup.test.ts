import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { LocalMaintenanceStore } from "@hitchlet/sqlite/maintenance";

const syncFailure = vi.hoisted(() => ({ fail: false }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        // Win32 FlushFileBuffers requires a writable file handle.
        if (args[1] === "r" || syncFailure.fail)
          throw Object.assign(new Error("flush failed"), { code: "EPERM" });
        await sync();
      };
      return handle;
    },
  };
});

it("publishes a verified Windows backup and leaves a failed flush unpublished", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-backup-"));
  const storage = await openStorage(dir);
  try {
    await initializeSimulatorLedger(storage);
    const store = new LocalMaintenanceStore(storage, dir);
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: "win32" } }),
    );
    syncFailure.fail = true;
    await expect(store.backup("failed")).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(await readdir(join(dir, "backups"))).toEqual([]);
    expect(await store.backups()).toEqual([]);
    syncFailure.fail = false;
    const view = await store.backup("complete");
    expect(view.verified).toBe(true);
    expect(await store.backup("complete")).toEqual(view);
    expect(await store.backups()).toEqual([view]);
    vi.unstubAllGlobals();
    const file = join(dir, "backups", view.id + ".sqlite");
    const snapshot = new Database(file, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(snapshot.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(
        snapshot.prepare("SELECT installation_id FROM installations").get(),
      ).toEqual(await storage.get("SELECT installation_id FROM installations"));
    } finally {
      snapshot.close();
    }
    expect(
      await storage.all(
        "SELECT state FROM operations WHERE kind='system.backup' ORDER BY rowid",
      ),
    ).toEqual([{ state: "failed" }, { state: "succeeded" }]);
  } finally {
    syncFailure.fail = false;
    vi.unstubAllGlobals();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
