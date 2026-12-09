import {
  mkdtemp,
  mkdir,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  lockToolDirectory,
  pruneToolDownloads,
  toolCachePolicySchema,
} from "../src/tool-cache.js";

const roots: string[] = [];
const now = 7_000_000;
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true })),
  );
});

async function cache() {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-cache-"));
  roots.push(root);
  const downloads = join(root, "downloads");
  const images = join(root, "images");
  await Promise.all([mkdir(downloads), mkdir(images)]);
  async function entry(id: string, secondsIdle: number) {
    const directory = join(downloads, id.repeat(64));
    await mkdir(directory);
    const disk = join(directory, "disk.ext4");
    await writeFile(disk, Buffer.alloc(100));
    const lastUsed = (now - secondsIdle * 1000) / 1000;
    await utimes(directory, lastUsed, lastUsed);
    return { directory, disk };
  }
  return { downloads, images, entry };
}

it.skipIf(process.platform !== "linux")(
  "excludes a second Agent until the first descriptor is closed",
  async () => {
    const { downloads } = await cache();
    const first = await lockToolDirectory(downloads);
    try {
      await expect(lockToolDirectory(downloads)).rejects.toThrow(
        "Another Runtime Agent",
      );
    } finally {
      await first.close();
    }
    await (await lockToolDirectory(downloads)).close();
  },
);

it("applies expiry and least-recently-used capacity only to unused Registry disks", async () => {
  const { downloads, images, entry } = await cache();
  const active = await entry("a", 120);
  await entry("b", 105);
  await entry("c", 65);
  await entry("d", 55);
  const staged = "e".repeat(64) + ".ext4";
  await writeFile(join(images, staged), Buffer.alloc(200));
  await pruneToolDownloads(
    downloads,
    toolCachePolicySchema.parse({ idleTtlSeconds: 90, maxBytes: 200 }),
    new Set([active.disk]),
    now,
  );
  expect((await readdir(downloads)).sort()).toEqual([
    "a".repeat(64),
    "d".repeat(64),
  ]);
  expect(await readdir(images)).toEqual([staged]);
  // A dropped loop reference frees an expired entry on the next sweep.
  await pruneToolDownloads(
    downloads,
    toolCachePolicySchema.parse({ idleTtlSeconds: 90 }),
    new Set(),
    now,
  );
  expect(await readdir(downloads)).toEqual(["d".repeat(64)]);
});

it("clears interrupted staging files and preserves a disk still used via a staged backing", async () => {
  const { downloads, images, entry } = await cache();
  const { directory } = await entry("a", 15);
  const metadata = "b".repeat(64) + ".json";
  await writeFile(join(directory, metadata), "validated manifest cache");
  await writeFile(
    join(directory, "disk.ext4.8c134698-155e-4d3b-aae6-611b5eecb798"),
    "partial download",
  );
  const policy = toolCachePolicySchema.parse({
    idleTtlSeconds: 1,
    maxBytes: 1,
  });
  await pruneToolDownloads(
    downloads,
    policy,
    new Set([join(images, "a".repeat(64) + ".ext4")]),
    now,
  );
  expect((await readdir(directory)).sort()).toEqual([metadata, "disk.ext4"]);
});
