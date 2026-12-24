import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const [os, architecture, installer, root] = process.argv.slice(2);
const extension = { macos: ".dmg", windows: ".exe" }[os];
if (
  !extension ||
  !["amd64", "arm64"].includes(architecture) ||
  !installer?.toLowerCase().endsWith(extension) ||
  !root
)
  throw new Error(
    "Usage: node scripts/package-docker-desktop.mjs <macos|windows> <amd64|arm64> <Docker Desktop installer> <Controller assets dir>",
  );

const directory = resolve(root, os, architecture);
await mkdir(directory, { recursive: true });
const stage = join(directory, ".installer-" + randomUUID());
const manifest = join(directory, ".release-" + randomUUID());

try {
  await copyFile(installer, stage);
  const bytes = (await stat(stage)).size;
  if (!bytes) throw new Error("The Docker Desktop installer is empty");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(stage)) hash.update(chunk);
  const digest = hash.digest("hex");
  await link(stage, join(directory, digest + extension)).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  await writeFile(manifest, JSON.stringify({ digest, bytes }) + "\n", {
    flag: "wx",
  });
  await rename(manifest, join(directory, "release.json"));
} finally {
  await rm(stage, { force: true });
  await rm(manifest, { force: true });
}
