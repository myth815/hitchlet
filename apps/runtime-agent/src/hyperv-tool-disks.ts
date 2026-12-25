import {
  chmod,
  lstat,
  readdir,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  OciDigestSchema,
  ToolPackOciSourceSchema,
  SaveArtifactSourceSchema,
  ArtifactRegistryCredentialSchema,
} from "@hitchlet/contracts";
import { z } from "zod";
import { ToolRegistry } from "./tool-registry.js";

export const toolDiskReleaseSchema = ToolPackOciSourceSchema.extend({
  origin: SaveArtifactSourceSchema.shape.origin,
}).strict();

async function identity(path: string) {
  const s = await lstat(path, { bigint: true });
  if (!s.isFile() || (s.mode & 0o200n) !== 0n)
    throw Error("Tool disk cache is not sealed");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String).join("/");
}

export async function checkCachedToolDisk(root: string, digest: string) {
  const dir = join(root, OciDigestSchema.parse(digest).slice(7));
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw Error("Tool cache directory changed");
  const record = z
    .object({ digest: OciDigestSchema, identity: z.string() })
    .strict()
    .parse(JSON.parse(await readFile(join(dir, "seal.json"), "utf8")));
  if (
    record.digest !== digest ||
    record.identity !== (await identity(join(dir, "disk.vhdx")))
  )
    throw Error("Tool disk cache changed since verification");
}

export async function listCachedToolDisks(root: string) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const digests: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const digest = "sha256:" + entry.name;
    try {
      await checkCachedToolDisk(root, digest);
      digests.push(digest);
    } catch {
      /* Changed or incomplete disks are unavailable for placement. */
    }
  }
  return digests.sort();
}

/** Stage the entire verified artifact before exposing its digest directory. */
export async function prewarmToolDisk(
  root: string,
  raw: unknown,
  credentials?: unknown,
  fetcher = fetch,
) {
  const { origin, ...source } = toolDiskReleaseSchema.parse(raw);
  const registry = new ToolRegistry(
    { origin, releases: {} },
    fetcher,
    ArtifactRegistryCredentialSchema.optional().parse(credentials),
    "windows",
  );
  const metadata = join(root, "releases");
  await mkdir(metadata, { recursive: true });
  const { digest } = await registry.resolveDisk(source, metadata);
  try {
    await checkCachedToolDisk(root, digest);
    return digest;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const stage = await mkdtemp(join(root, ".prewarm-"));
  const disk = join(stage, "disk.vhdx");
  try {
    await registry.download(digest, disk, source, metadata);
    await chmod(disk, 0o444);
    await writeFile(
      join(stage, "seal.json"),
      JSON.stringify({ digest, identity: await identity(disk) }),
      { flag: "wx" },
    );
    try {
      await rename(stage, join(root, digest.slice(7)));
    } catch (e) {
      if (
        !["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(
          (e as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw e;
      await checkCachedToolDisk(root, digest);
    }
    return digest;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
