import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  lstat,
  mkdtemp,
  mkdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type {
  VmRetainedContentMetadata,
  VmRetainedContentQuery,
} from "@hitchlet/contracts/internal";
import {
  openRetainedScopedFilesystem,
  type ScopedRead,
} from "./retained-scoped-filesystem.js";

const exec = promisify(execFile);
const entity = z
  .object({
    "dev-entry": z.string().optional(),
    "mount-point": z.string().optional(),
  })
  .passthrough();
const attachSchema = z
  .object({ "system-entities": z.array(entity) })
  .passthrough();
const infoSchema = z
  .object({
    images: z.array(
      z
        .object({
          "image-path": z.string(),
          "system-entities": z.array(entity),
        })
        .passthrough(),
    ),
  })
  .passthrough();
const diskInfoSchema = z
  .object({
    MountPoint: z.string().optional(),
    VolumeUUID: z.string().optional(),
    ReadOnlyVolume: z.boolean().optional(),
    Writable: z.boolean().optional(),
  })
  .passthrough();
const device = /^\/dev\/disk\d+$/u;
export class RetainedFilesystemUnsupported extends Error {}
export class RetainedMountCleanupUnconfirmed extends Error {
  constructor(
    readonly retry: () => Promise<void>,
    cause: unknown,
  ) {
    super("retained_mount_cleanup_unconfirmed", { cause });
  }
}
export interface ReadonlyTar {
  readonly chunks: AsyncIterator<Buffer>;
  readonly metadata?: VmRetainedContentMetadata;
  close(): Promise<void>;
}

/** Opens the exact sealed raw image on a private read-only mount; no guest is started. */
export async function openTartReadonlyTar(
  image: string,
  expectedVolumeId?: string,
  signal?: AbortSignal,
  query?: VmRetainedContentQuery,
): Promise<ReadonlyTar> {
  if (process.platform !== "darwin")
    throw new RetainedFilesystemUnsupported("tart_readonly_mount_unavailable");
  signal?.throwIfAborted();
  const original = await lstat(image, { bigint: true });
  const directory = await mkdtemp(
      join(await realpath(tmpdir()), "hitchlet-retained-read-"),
    ),
    mount = join(directory, "mount");
  await mkdir(mount, { mode: 0o700 });
  let scoped: ScopedRead | undefined;
  let attached: string | undefined,
    eligible = false,
    cleaned = false,
    child: ReturnType<typeof spawn> | undefined,
    exited: Promise<number | null> | undefined,
    closing: Promise<void> | undefined;
  async function plist(
    command: string,
    args: string[],
    name: string,
    abort?: AbortSignal,
  ) {
    const result = await exec(command, args, {
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 45_000,
      ...(abort && { signal: abort }),
    });
    const file = join(directory, name + ".plist");
    await writeFile(file, result.stdout, { mode: 0o600 });
    const converted = await exec(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", file],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 10_000 },
    );
    return JSON.parse(converted.stdout) as unknown;
  }
  async function images() {
    return infoSchema
      .parse(await plist("/usr/bin/hdiutil", ["info", "-plist"], "inventory"))
      .images.filter((i) => i["image-path"] === image);
  }
  function top(entities: readonly z.infer<typeof entity>[]) {
    const all = entities.flatMap((e) =>
      e["dev-entry"] && device.test(e["dev-entry"]) ? [e["dev-entry"]] : [],
    );
    return all[0];
  }
  async function detach() {
    if (cleaned) return;
    await scoped?.close();
    if (child && child.exitCode === null && child.signalCode === null)
      child.kill();
    await exited?.catch(() => undefined);
    if (!attached && eligible) {
      const matches = await images();
      if (matches.length > 1) throw Error("retained_mount_identity_ambiguous");
      if (matches[0]) attached = top(matches[0]["system-entities"]);
    }
    if (attached) {
      if (!device.test(attached))
        throw Error("retained_mount_identity_invalid");
      await exec("/usr/bin/hdiutil", ["detach", attached], {
        timeout: 30_000,
      }).catch(async (error: unknown) => {
        if ((await images()).length) throw error;
      });
      attached = undefined;
    }
    if (eligible && (await images()).length)
      throw Error("retained_mount_cleanup_unconfirmed");
    const after = await lstat(image, { bigint: true });
    await rm(directory, { recursive: true, force: true });
    cleaned = true;
    if (
      after.dev !== original.dev ||
      after.ino !== original.ino ||
      after.size !== original.size ||
      after.mtimeNs !== original.mtimeNs
    )
      throw Error("retained_image_changed");
  }
  const close = () =>
    (closing ??= detach().catch((e) => {
      closing = undefined;
      throw e;
    }));
  try {
    if ((await images()).length)
      throw new RetainedFilesystemUnsupported(
        "retained_image_already_attached",
      );
    eligible = true;
    const result = attachSchema.parse(
      await plist(
        "/usr/bin/hdiutil",
        [
          "attach",
          "-readonly",
          "-nobrowse",
          "-mountpoint",
          mount,
          "-plist",
          "-imagekey",
          "diskimage-class=CRawDiskImage",
          image,
        ],
        "attach",
        signal,
      ),
    );
    attached = top(result["system-entities"]);
    const mounted = result["system-entities"].flatMap((e) =>
      e["mount-point"] ? [e["mount-point"]] : [],
    );
    if (!attached || mounted.length !== 1 || mounted[0] !== mount)
      throw new RetainedFilesystemUnsupported(
        "retained_multi_volume_or_filesystem_unsupported",
      );
    const info = diskInfoSchema.parse(
      await plist(
        "/usr/sbin/diskutil",
        ["info", "-plist", mount],
        "volume",
        signal,
      ),
    );
    if (
      info.MountPoint !== mount ||
      !(info.ReadOnlyVolume === true || info.Writable === false) ||
      (expectedVolumeId &&
        info.VolumeUUID?.toLowerCase() !== expectedVolumeId.toLowerCase())
    )
      throw new RetainedFilesystemUnsupported(
        "retained_readonly_volume_unverified",
      );
    signal?.throwIfAborted();
    if (query) {
      scoped = await openRetainedScopedFilesystem(mount, query, signal);
      return { metadata: scoped.metadata, chunks: scoped.chunks, close };
    }
    child = spawn(
      "/usr/bin/tar",
      [
        "--format",
        "pax",
        "--no-mac-metadata",
        "--no-acls",
        "--no-xattrs",
        "--one-file-system",
        "-cf",
        "-",
        "-C",
        mount,
        ".",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stderr?.resume();
    exited = new Promise((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", (code) => resolve(code));
    });
    void exited.catch(() => undefined);
    const chunks = child.stdout![
      Symbol.asyncIterator
    ]() as AsyncIterator<Buffer>;
    return {
      chunks: {
        async next() {
          const next = await chunks.next();
          if (next.done) {
            if ((await exited) !== 0) throw Error("retained_tar_failed");
            await close();
          }
          return next;
        },
      },
      close,
    };
  } catch (e) {
    try {
      await close();
    } catch (cleanup) {
      throw new RetainedMountCleanupUnconfirmed(close, cleanup);
    }
    // DiskImages reports this exact boundary for unsupported guest filesystems
    // such as Linux ext4 on an unmodified macOS host. DiskImages localizes this message.
    const stderr =
      e && typeof e === "object" && "stderr" in e ? String(e.stderr) : "";
    if (
      /no mountable file systems|no mountable filesystems|not recognized as a disk image|无可装载的文件系统/iu.test(
        stderr,
      )
    )
      throw new RetainedFilesystemUnsupported(
        "retained_guest_filesystem_unsupported",
      );
    throw e;
  }
}
