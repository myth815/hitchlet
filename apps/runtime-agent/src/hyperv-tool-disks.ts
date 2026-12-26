import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  ArtifactRegistryCredentialSchema,
  OciDigestSchema,
  SaveArtifactSourceSchema,
  ToolPackOciSourceSchema,
} from "@hitchlet/contracts";
import { z } from "zod";
import { ToolRegistry } from "./tool-registry.js";
import { HyperVParentChecks } from "./hyperv-parent-disks.js";

const toolDiskReleaseSchema = ToolPackOciSourceSchema.extend({
  origin: SaveArtifactSourceSchema.shape.origin,
}).strict();
const vhdType = z.enum(["Fixed", "Dynamic"]);
const standaloneVhdx = z
  .object({
    format: z.literal("VHDX"),
    type: vhdType,
    parentPath: z.union([z.null(), z.literal("")]),
  })
  .strict();
const fileIdentity = z
  .object({ file: z.string(), changeTimeNs: z.string() })
  .strict();
const diskSeal = z
  .object({ digest: OciDigestSchema, identity: fileIdentity, vhdType })
  .strict();
const exec = promisify(execFile);

async function inspectHyperVImage(path: string): Promise<unknown> {
  if (process.platform !== "win32")
    throw Error("Tool disk inspection requires Windows Hyper-V");
  const { stdout } = await exec(
    "powershell.exe",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; $v=Get-VHD -Path $env:HITCHLET_TOOL_VHDX -ErrorAction Stop; " +
        "@{format=[string]$v.VhdFormat;type=[string]$v.VhdType;parentPath=[string]$v.ParentPath}|ConvertTo-Json -Compress",
    ],
    {
      env: { ...process.env, HITCHLET_TOOL_VHDX: path },
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 8192,
    },
  );
  return JSON.parse(stdout.replace(/^\uFEFF/u, ""));
}

async function identity(path: string) {
  const s = await lstat(path, { bigint: true });
  if (!s.isFile() || (s.mode & 0o200n) !== 0n)
    throw Error("Tool disk cache is not sealed");
  return {
    file: [s.dev, s.ino, s.size, s.mtimeNs].map(String).join("/"),
    changeTimeNs: String(s.ctimeNs),
  };
}

async function inheritCachePermissions(directory: string) {
  if (process.platform !== "win32") return;
  // A same-volume NTFS move can retain the private staging DACL. Let exactly
  // these two published objects inherit from the operator's existing cache root.
  for (const path of [directory, join(directory, "disk.vhdx")])
    await exec("icacls.exe", [path, "/reset", "/L", "/Q"], {
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 8192,
    });
}

async function checkDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw Error("Tool cache directory changed");
}

export async function checkCachedToolDisk(
  root: string,
  digest: string,
  parentChecks = new HyperVParentChecks(),
  waitForVerification = true,
) {
  const dir = join(root, OciDigestSchema.parse(digest).slice(7));
  await checkDirectory(dir);
  const record = diskSeal.parse(
    JSON.parse(await readFile(join(dir, "seal.json"), "utf8")),
  );
  const path = join(dir, "disk.vhdx");
  const current = await identity(path);
  if (
    record.digest !== digest ||
    record.identity.file !== current.file ||
    (record.identity.changeTimeNs !== current.changeTimeNs &&
      (process.platform !== "win32" ||
        !(await parentChecks.matches(
          path,
          digest.slice(7),
          JSON.stringify(current),
          async () => JSON.stringify(await identity(path)),
          waitForVerification,
        ))))
  )
    throw Error("Tool disk cache changed since verification");
}

export async function listCachedToolDisks(
  root: string,
  parentChecks = new HyperVParentChecks(),
  waitForVerification = true,
) {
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
      await checkCachedToolDisk(
        root,
        digest,
        parentChecks,
        waitForVerification,
      );
      digests.push(digest);
    } catch {
      /* Changed or incomplete disks are unavailable for placement. */
    }
  }
  return digests.sort();
}

async function clearInterruptedTransfers(privateRoot: string) {
  for (const entry of await readdir(privateRoot, { withFileTypes: true })) {
    const pid = /^\.prewarm-([1-9]\d*)-[a-zA-Z0-9]{6}$/u.exec(entry.name)?.[1];
    if (!pid || !entry.isDirectory()) continue;
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        await rm(join(privateRoot, entry.name), {
          recursive: true,
          force: true,
        });
    }
  }
}

/** Publish a digest directory only after the stream and native image metadata both verify. */
export async function prewarmToolDisk(
  root: string,
  raw: unknown,
  credentials?: unknown,
  fetcher = fetch,
  inspectVhd: (path: string) => Promise<unknown> = inspectHyperVImage,
  inheritPermissions = inheritCachePermissions,
) {
  const { origin, ...source } = toolDiskReleaseSchema.parse(raw);
  const registry = new ToolRegistry(
    { origin, releases: {} },
    fetcher,
    ArtifactRegistryCredentialSchema.optional().parse(credentials),
    "windows",
  );
  // Only verified digest directories are exposed under the optional SMB share.
  const privateRoot = root + "-state";
  const metadata = join(privateRoot, "releases");
  await mkdir(metadata, { recursive: true, mode: 0o700 });
  await mkdir(root, { recursive: true });
  await clearInterruptedTransfers(privateRoot);
  const { digest, diskSize } = await registry.resolveDisk(source, metadata);
  const target = join(root, digest.slice(7));

  async function verifyImage(disk: string, rehash: boolean) {
    const before = await identity(disk);
    if (rehash) {
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of createReadStream(disk)) {
        bytes += chunk.length;
        if (bytes > diskSize) throw Error("Tool disk cache length changed");
        hash.update(chunk);
      }
      if (bytes !== diskSize || "sha256:" + hash.digest("hex") !== digest)
        throw Error("Tool disk cache changed since verification");
    }
    const image = standaloneVhdx.safeParse(await inspectVhd(disk));
    if (!image.success)
      throw Error("Expected a standalone fixed or dynamic VHDX");
    const after = await identity(disk);
    if (
      before.file !== after.file ||
      before.changeTimeNs !== after.changeTimeNs
    )
      throw Error("Tool disk changed during verification");
    return { file: after.file, type: image.data.type };
  }

  async function publishSeal(
    verified: Awaited<ReturnType<typeof verifyImage>>,
  ) {
    await inheritPermissions(target);
    const current = await identity(join(target, "disk.vhdx"));
    if (current.file !== verified.file)
      throw Error("Tool disk changed while publishing");
    // Record the post-ACL ctime. Publish placement evidence only after the file is readable.
    const value = JSON.stringify({
      digest,
      identity: current,
      vhdType: verified.type,
    });
    const temporary = join(target, ".seal-" + randomUUID() + ".json");
    try {
      await writeFile(temporary, value, { flag: "wx", mode: 0o600 });
      await rename(temporary, join(target, "seal.json"));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  let exists = true;
  try {
    await checkDirectory(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    exists = false;
  }
  if (exists) {
    try {
      await checkCachedToolDisk(root, digest);
    } catch {
      // Repair evidence only by rechecking the existing bytes. Never replace a parent in use.
      await publishSeal(await verifyImage(join(target, "disk.vhdx"), true));
    }
    return digest;
  }
  const stage = await mkdtemp(
    join(privateRoot, ".prewarm-" + process.pid + "-"),
  );
  const disk = join(stage, "disk.vhdx");
  try {
    await registry.download(digest, disk, source, metadata);
    await chmod(disk, 0o444);
    const verified = await verifyImage(disk, false);
    try {
      await rename(stage, target);
    } catch (e) {
      if (
        !["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(
          (e as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw e;
      await checkCachedToolDisk(root, digest);
      return digest;
    }
    await publishSeal(verified);
    return digest;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
