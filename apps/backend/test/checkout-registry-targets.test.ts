import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { createCheckoutRegistryTargets } from "../src/bootstrap/providers/runtime/checkout-registry-targets.js";
it("maps logical artifact/delta/snapshot to independently configured private site Registries", async () => {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-registry-targets-"));
  const db = await openStorage(join(root, "db"));
  try {
    const sourceId = "default",
      siteId = randomUUID(),
      first = randomUUID(),
      second = randomUUID();
    await db.run("INSERT INTO artifact_sources VALUES(?,?,?,?,?,?)", [
      sourceId,
      "source",
      "https://artifact.example.invalid",
      null,
      1,
      null,
    ]);
    const sources = {
      artifact: {
        artifactSourceId: sourceId,
        repository: "hitchlet-private/base",
      },
      delta: {
        origin: "https://delta.example.invalid",
        repository: "hitchlet-private/delta",
      },
      snapshot: {
        origin: "https://snapshot.example.invalid",
        repository: "hitchlet-private/snapshot",
      },
    };
    const config = {
      targets: [
        {
          id: first,
          siteIds: [siteId, "local"],
          sources,
          autoArchive: { checkout: true, system: false },
        },
        { id: second, sources },
      ],
      defaultTargetId: second,
    };
    const path = join(root, "targets.json");
    await writeFile(path, JSON.stringify(config));
    const targets = await createCheckoutRegistryTargets(db, undefined, path);
    expect(targets.targetForSite(siteId)).toBe(first);
    expect(targets.targetForSite("local")).toBe(first);
    expect(targets.automaticForSite("local", "checkout")).toBe(true);
    expect(targets.automaticForSite("local", "system")).toBe(false);
    expect(targets.automaticForSite("local", "workspace")).toBe(true);
    expect(targets.targetForSite(randomUUID())).toBe(second);
    expect(await targets.endpoint(first, "artifact")).toEqual({
      origin: "https://artifact.example.invalid",
      repository: "hitchlet-private/base",
    });
    expect(await targets.endpoint(first, "delta")).toEqual({
      origin: "https://delta.example.invalid",
      repository: "hitchlet-private/delta",
    });
    expect(await targets.endpoint(first, "snapshot")).toEqual({
      origin: "https://snapshot.example.invalid",
      repository: "hitchlet-private/snapshot",
    });
    await expect(
      targets.endpoint(randomUUID(), "snapshot"),
    ).rejects.toMatchObject({ reason: "registry_unavailable" });
    await writeFile(
      path,
      JSON.stringify({
        targets: [
          {
            id: first,
            sources: {
              ...sources,
              delta: {
                origin: "https://delta.example.invalid",
                repository: "public/delta",
              },
            },
          },
        ],
      }),
    );
    await expect(
      createCheckoutRegistryTargets(db, undefined, path),
    ).rejects.toThrow();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
