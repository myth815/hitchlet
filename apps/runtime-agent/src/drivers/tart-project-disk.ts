import { createReadStream } from "node:fs";
import { runFixedCommand } from "../command-exec.js";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import {
  tartAllocationOwnerTuple,
  type TartAllocationIdentity,
  type TartProjectBinding,
} from "@hitchlet/contracts/internal";
import { canonical } from "../canonical.js";

/** APFS clone-file adapter. The native disk stays on its original backing until discarded. */
export class TartProjectFiles {
  private readonly checked = new Map<string, string>();

  async prepare(
    identity: TartAllocationIdentity,
    project: TartProjectBinding,
  ): Promise<string> {
    const p = paths(identity, project);
    const { disk } = project;
    await this.checkBase(disk.base.file, disk.base.version);
    await privateDirectory(p.root, true);
    await privateDirectory(p.namespace, true);
    await privateDirectory(p.directory, true);
    const definition = await readMarker(p.definition);
    const borrower = await readMarker(p.lease);
    const file = await fileInfo(p.file);
    if (definition === undefined) {
      if (disk.source === "saved" || file || borrower)
        throw new Error("Tart project disk definition is missing");
      await writeMarker(p.definition, p.binding);
    } else if (definition !== p.binding) {
      throw new Error("Tart project disk owner or physical binding changed");
    }
    if (
      disk.source === "saved"
        ? !file
        : file !== undefined && borrower !== p.owner
    )
      throw new Error("Tart project disk is unavailable for this allocation");
    if (borrower === undefined) await writeMarker(p.lease, p.owner);
    else if (borrower !== p.owner)
      throw new Error("Tart project disk already attached");
    if (!file) {
      await cloneTartFile(disk.base.file, p.file);
    }
    if (disk.source === "new") await chmod(p.file, 0o600);
    return p.file;
  }

  /** Reads the allocation marker even if its VM is already absent. */
  async held(
    identity: TartAllocationIdentity,
    project: TartProjectBinding,
  ): Promise<boolean> {
    const p = paths(identity, project);
    if (
      !(await privateDirectory(p.root, false)) ||
      !(await privateDirectory(p.namespace, false)) ||
      !(await privateDirectory(p.directory, false))
    )
      return false;
    const borrower = await readMarker(p.lease);
    if (borrower !== p.owner) return false;
    if ((await readMarker(p.definition)) !== p.binding)
      throw new Error("Tart project disk ownership cannot be confirmed");
    return true;
  }

  async release(
    identity: TartAllocationIdentity,
    project: TartProjectBinding,
    disposition: "save" | "discard",
  ): Promise<void> {
    const p = paths(identity, project);
    if (
      !(await privateDirectory(p.root, false)) ||
      !(await privateDirectory(p.namespace, false)) ||
      !(await privateDirectory(p.directory, false))
    )
      return;
    const definition = await readMarker(p.definition);
    const borrower = await readMarker(p.lease);
    if (borrower === p.owner && definition !== p.binding)
      throw new Error("Tart project disk ownership cannot be confirmed");
    if (
      (definition !== undefined && definition !== p.binding) ||
      (borrower !== undefined && borrower !== p.owner)
    )
      return;
    const file = await fileInfo(p.file);
    if (borrower === undefined && file) return;
    if (file && disposition === "save") {
      await unlink(p.lease);
      return;
    }
    if (file) await unlink(p.file);
    if (borrower !== undefined) await unlink(p.lease);
    if (definition !== undefined) await unlink(p.definition);
    await rmdir(p.directory);
  }

  private async checkBase(file: string, version: string): Promise<void> {
    const before = await fileInfo(file);
    if (
      !before ||
      (before.mode & 0o222n) !== 0n ||
      (await realpath(file)) !== file ||
      before.uid !== BigInt(process.getuid?.() ?? -1)
    )
      throw new Error("Tart project mother must be sealed in the local cache");
    const identity = [
      before.dev,
      before.ino,
      before.size,
      before.mtimeNs,
      before.ctimeNs,
      version,
    ].join(":");
    if (this.checked.get(file) === identity) return;
    const digest = createHash("sha256");
    for await (const data of createReadStream(file)) digest.update(data);
    const after = await fileInfo(file);
    if (
      !after ||
      [
        after.dev,
        after.ino,
        after.size,
        after.mtimeNs,
        after.ctimeNs,
        version,
      ].join(":") !== identity ||
      "sha256:" + digest.digest("hex") !== version
    )
      throw new Error("Tart project mother differs from the selected version");
    this.checked.set(file, identity);
  }
}

export async function cloneTartFile(
  source: string,
  target: string,
): Promise<void> {
  await runFixedCommand("/usr/bin/osascript", [
    "-l",
    "JavaScript",
    "-e",
    'ObjC.bindFunction("clonefile",["int",["char *","char *","int"]]);function run(argv){if($.clonefile(argv[0],argv[1],0)!==0)throw Error("APFS clonefile failed");}',
    source,
    target,
  ]);
}

function paths(identity: TartAllocationIdentity, project: TartProjectBinding) {
  const owner = canonical(tartAllocationOwnerTuple(identity));
  const { disk, storage } = project;
  const root = join(storage.path, ".hitchlet-project-disks");
  const namespace = join(root, z.uuid().parse(identity.runtimeIdentityId));
  const directory = join(namespace, disk.id);
  return {
    root,
    namespace,
    directory,
    owner,
    file: join(directory, "project.img"),
    definition: join(directory, "base.json"),
    lease: join(directory, "allocation.json"),
    binding: canonical({
      installationId: identity.installationId,
      runtimeIdentityId: identity.runtimeIdentityId,
      consumerId: disk.consumerId,
      id: disk.id,
      base: disk.base,
      storage,
    }),
  };
}

async function fileInfo(path: string) {
  const item = await lstat(path, { bigint: true }).catch(missing);
  if (item && !item.isFile())
    throw new Error("Tart project path is not a regular file");
  return item;
}

async function privateDirectory(
  path: string,
  create: boolean,
): Promise<boolean> {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  const item = await lstat(path).catch(missing);
  if (!item) return false;
  if (
    !item.isDirectory() ||
    item.uid !== process.getuid?.() ||
    (item.mode & 0o077) !== 0
  )
    throw new Error("Tart project directory is not private");
  return true;
}

async function readMarker(path: string): Promise<string | undefined> {
  const file = await fileInfo(path);
  if (!file) return undefined;
  if (
    (file.mode & 0o077n) !== 0n ||
    file.size > 4096n ||
    file.uid !== BigInt(process.getuid?.() ?? -1)
  )
    throw new Error("Tart project marker is invalid");
  return readFile(path, "utf8");
}

function writeMarker(path: string, data: string): Promise<void> {
  return writeFile(path, data, { flag: "wx", mode: 0o600, flush: true });
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}
