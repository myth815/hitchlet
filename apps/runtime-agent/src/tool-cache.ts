import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readFile,
  rm,
  rmdir,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const toolCachePolicySchema = z
  .object({
    idleTtlSeconds: z.number().int().positive().max(31_536_000).default(604800),
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .default(8 * 1024 ** 3),
    sweepIntervalSeconds: z.number().int().positive().max(86400).default(60),
  })
  .strict();

export type ToolCachePolicy = z.infer<typeof toolCachePolicySchema>;

export function isMissingToolCachePath(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

/** Retain the file descriptor until Agent exit, including across shutdown of its HTTP listener. */
export async function lockToolDirectory(
  directory: string,
): Promise<FileHandle> {
  const handle = await open(
    join(directory, ".agent.lock"),
    constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR,
    0o600,
  );
  try {
    const file = await handle.stat();
    if (
      !file.isFile() ||
      file.uid !== process.geteuid?.() ||
      (file.mode & 0o077) !== 0
    )
      throw new Error("Invalid Runtime tool directory lock file");
    // The child locks the same open file description that the Agent continues to hold.
    const command = spawn(
      "flock",
      ["--exclusive", "--nonblock", "--conflict-exit-code", "75", "3"],
      {
        stdio: ["ignore", "ignore", "ignore", handle.fd],
        signal: AbortSignal.timeout(5000),
        killSignal: "SIGKILL",
      },
    );
    const [code] = await once(command, "exit");
    if (code === 75)
      throw new Error("Another Runtime Agent owns the tool directory");
    if (code !== 0)
      throw new Error("Could not lock the Runtime tool directory");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** A loop can remain live in a guest namespace after the host mount disappears. */
export async function attachedToolDiskPaths(): Promise<ReadonlySet<string>> {
  const devices = (await readdir("/sys/block")).filter((name) =>
    /^loop\d+$/u.test(name),
  );
  const backing = await Promise.all(
    devices.map(async (device) => {
      try {
        return (
          await readFile(`/sys/block/${device}/loop/backing_file`, "utf8")
        ).trim();
      } catch (error) {
        if (!isMissingToolCachePath(error)) throw error;
        return undefined; // An unbound or concurrently released loop has no backing file.
      }
    }),
  );
  return new Set(backing.filter((path) => path !== undefined));
}

const downloadFile = /^(?:disk\.ext4|[a-f0-9]{64}\.json)$/u;
const interruptedDownload =
  /^(?:disk\.ext4|[a-f0-9]{64}\.json)\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/** Operates only on the protected Runtime-owned download tree, under its action queue. */
export async function pruneToolDownloads(
  root: string,
  policy: ToolCachePolicy,
  inUse: ReadonlySet<string>,
  now: number,
): Promise<void> {
  const cached = await readdir(root, { withFileTypes: true });
  let bytes = 0;
  const candidates = [];
  for (const entry of cached) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/u.test(entry.name)) continue;
    const directory = join(root, entry.name);
    const lastUsed = (await lstat(directory)).mtimeMs;
    const files = [];
    for (const file of await readdir(directory, { withFileTypes: true })) {
      // The writer and sweep share one queue. A staging file cannot still be in flight.
      if (file.isFile() && interruptedDownload.test(file.name)) {
        await rm(join(directory, file.name), { force: true });
      } else files.push(file);
    }
    const recognized = files.filter(
      (file) => file.isFile() && downloadFile.test(file.name),
    );
    const paths = recognized.map((file) => join(directory, file.name));
    const size = (await Promise.all(paths.map((file) => lstat(file)))).reduce(
      (total, file) => total + file.size,
      0,
    );
    bytes += size;
    const disk = join(directory, "disk.ext4");
    const staged = join(root, "..", "images", entry.name + ".ext4");
    if (
      recognized.length === files.length &&
      ![disk, staged].some(
        (file) => inUse.has(file) || inUse.has(file + " (deleted)"),
      )
    )
      candidates.push({ directory, paths, lastUsed, size });
  }
  candidates.sort((a, b) => a.lastUsed - b.lastUsed);
  for (const candidate of candidates) {
    if (
      candidate.lastUsed > now - policy.idleTtlSeconds * 1000 &&
      bytes <= policy.maxBytes
    )
      break;
    for (const path of candidate.paths) await rm(path, { force: true });
    await rmdir(candidate.directory);
    bytes -= candidate.size;
  }
}
