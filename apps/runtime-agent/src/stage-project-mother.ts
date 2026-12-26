import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  ToolPackOciSourceSchema,
  type ToolPackOciSource,
} from "@hitchlet/contracts";
import { runFixedCommand } from "./command-exec.js";
import { parseMountInfo } from "./mount-info.js";
import { isMissingToolCachePath, lockToolDirectory } from "./tool-cache.js";
import { verifyImage } from "./tool-packs.js";
import type { ToolRegistry } from "./tool-registry.js";

/** Stages an immutable Registry release before exposing it in the project catalog. */
export async function stageProjectMother(
  registry: ToolRegistry,
  input: ToolPackOciSource,
  root: string,
) {
  const source = ToolPackOciSourceSchema.parse(input);
  await privateDirectory(root);
  const releaseDirectory = join(root, source.manifestDigest.slice(7));
  await mkdir(releaseDirectory, { mode: 0o700 }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(releaseDirectory);
  const lock = await lockToolDirectory(releaseDirectory);
  try {
    const release = await registry.resolveDisk(source, releaseDirectory);
    const file = join(releaseDirectory, "mother.ext4");
    try {
      await verifyImage(file, release.digest);
    } catch (error) {
      if (!isMissingToolCachePath(error)) throw error;
      await registry.download(release.digest, file, source, releaseDirectory);
    }

    const point = join(releaseDirectory, "readonly");
    const find = async () =>
      parseMountInfo(await readFile("/proc/self/mountinfo", "utf8")).find(
        (mount) => mount.point === point,
      );
    let mount = await find();
    if (!mount) {
      await mkdir(point, { mode: 0o700 }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        },
      );
      await privateDirectory(point);
      await runFixedCommand("mount", [
        "-t",
        "ext4",
        "-o",
        "loop,ro,noload,nosuid,nodev",
        file,
        point,
      ]);
      mount = await find();
    }
    if (
      !mount ||
      mount.fs !== "ext4" ||
      mount.root !== "/" ||
      !mount.options.includes("ro") ||
      !mount.source.startsWith("/dev/loop") ||
      !/^[0-9]+$/u.test(mount.source.slice("/dev/loop".length)) ||
      (
        await readFile(
          "/sys/dev/block/" + mount.device + "/loop/backing_file",
          "utf8",
        )
      ).trimEnd() !== file
    )
      throw new Error(
        "Project mother mount does not match the verified Registry disk",
      );
    return {
      versionId: release.digest,
      name: release.declaration.name,
      storageRoot: {
        sourceRef: point,
        mountPoint: point,
        mountSource: mount.source,
        protocol: "local" as const,
        secretVersionRef: null,
      },
    };
  } finally {
    await lock.close();
  }
}

async function privateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== 0 ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw new Error(
      "Project mother cache must be a private root-owned directory",
    );
}
