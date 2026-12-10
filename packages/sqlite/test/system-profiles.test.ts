import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProfileFrame,
  SystemProfileRelease,
} from "@hitchlet/contracts/lease-monitoring";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteSystemProfiles } from "@hitchlet/sqlite/lease-monitoring";
import { expect, it } from "vitest";

it("persists each scope independently and rejects a sample issued before disable or replacement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-system-profile-"));
  const storage = await openStorage(dir);
  try {
    const profiles = new SQLiteSystemProfiles(storage);
    const resource = randomUUID();
    const release: SystemProfileRelease = {
      origin: "http://127.0.0.1:33500",
      repository: "fixture/profile",
      manifestDigest: "sha256:" + "a".repeat(64),
      diskDigest: "sha256:" + "b".repeat(64),
    };
    await profiles.save("host", resource, release, 5);
    await profiles.save("engine", resource, release, 2);
    const rows = await profiles.enabled();
    const host = rows.find((row) => row.scope === "host")!;
    const engine = rows.find((row) => row.scope === "engine")!;
    const now = Date.now();
    const sample: ProfileFrame = {
      streamId: randomUUID(),
      sequence: 1000,
      monotonicAtMs: 1000,
      sample: { observedAtMs: now, memoryBytes: 128 },
    };
    await profiles.record(host, sample, undefined);
    await profiles.record(
      engine,
      { ...sample, sample: { ...sample.sample, memoryBytes: 32 } },
      24,
    );
    await profiles.stop("host", resource);
    await profiles.record(
      host,
      { ...sample, sequence: 2000, monotonicAtMs: 2000 },
      undefined,
    );
    await profiles.save("engine", resource, release, 10);
    await profiles.record(
      engine,
      { ...sample, sequence: 2000, monotonicAtMs: 2000 },
      99,
    );
    await expect(
      profiles.history("host", resource, now - 5000, now + 5000),
    ).resolves.toEqual({ samples: [sample], events: [] });
    await expect(
      profiles.history("engine", resource, now - 5000, now + 5000),
    ).resolves.toEqual({
      samples: [{ ...sample, sample: { ...sample.sample, memoryBytes: 32 } }],
      events: [],
    });
    await expect(profiles.status("host", resource)).resolves.toMatchObject({
      enabled: false,
      processId: null,
    });
    await expect(profiles.status("engine", resource)).resolves.toMatchObject({
      enabled: true,
      intervalSeconds: 10,
      processId: 24,
    });
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
