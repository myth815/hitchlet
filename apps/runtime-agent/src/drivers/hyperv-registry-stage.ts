import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rmdir,
  unlink,
  rename,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

import {
  type VmNativeArchiveStageSelection,
  type VmRuntimeExchangeResult,
} from "@hitchlet/contracts/internal";
import type { EngineStorageBacking } from "@hitchlet/contracts/admin";
import type { HyperVLocalDriver } from "./hyperv.js";
import { hash } from "../canonical.js";
import { archiveStagePartialName } from "../archive-stage-transfer.js";
import { windowsPowerShell } from "../windows-powershell.js";
import { hyperVPowerShellProgram } from "./hyperv-powershell-program.js";
import {
  sameNativePath,
  verifySealedReplica,
} from "./hyperv-checkout-replica.js";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const sizeBytes = z.number().int().positive().safe();
type StageCommand = {
  kind: "prepare-stage" | "accept-stage" | "release-stage";
  selection: VmNativeArchiveStageSelection;
};
const disk = z
  .object({ path: z.string(), digest, dataWriteGuid: z.uuid(), sizeBytes })
  .strict();
const files = z.array(disk).min(2);
const receipt = z
  .object({
    binding: digest,
    evidenceId: z.uuid(),
    ids: z.array(z.string()).optional(),
    layers: files.optional(),
    resetting: z.literal(true).optional(),
    relinkId: z.uuid().optional(),
  })
  .strict();
type Owner = z.infer<typeof receipt>;
type Layer = z.infer<typeof disk>;
type RelinkGuard = {
  path: string;
  binding: string;
  evidenceId: string;
  relinkId: string;
  ids: string[];
};
type Workspace = { diskId: string; partitionId: string };
const reject = (): never => {
  throw Error("Hyper-V registry stage binding changed");
};
function guid(s: string) {
  return z
    .uuid()
    .parse(s.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"));
}

function layout(request: VmNativeArchiveStageSelection, root: string) {
  let workspace: Workspace | undefined;
  const layers = request.members.map(({ name, digest, sizeBytes }, index) => {
    const match =
      /^layer-([0-9]{4})-([0-9a-f]{32})(?:-([0-9a-f]{32})-([0-9a-f]{32}))?\.vhdx$/.exec(
        name,
      );
    if (
      !match ||
      Number(match[1]) !== index ||
      Boolean(match[3]) !==
        (request.slot.kind === "workspace" &&
          index === request.members.length - 1)
    )
      return reject();
    if (match[3] && match[4])
      workspace = { diskId: guid(match[3]), partitionId: guid(match[4]) };
    return {
      path: join(root, name),
      dataWriteGuid: guid(match[2]!),
      digest,
      sizeBytes,
    };
  });
  return { layers, workspace };
}

async function native(
  layers: Layer[],
  workspace: Workspace | undefined,
  relink: boolean,
  guard?: RelinkGuard,
) {
  if (process.platform !== "win32") return reject();
  const child = spawn(
    windowsPowerShell(),
    hyperVPowerShellProgram(
      new URL("./hyperv-retained-content.ps1", import.meta.url),
    ),
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  const exit = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {});
  child.stdin.end(
    JSON.stringify({ registryStage: true, layers, workspace, relink, guard }) +
      "\n",
  );
  let json = "";
  child.stdout.setEncoding("utf8");
  for await (const chunk of child.stdout) json += chunk;
  if ((await exit) !== 0) return reject();
  return z.object({ layers: files }).strict().parse(JSON.parse(json)).layers;
}

async function exactPath(path: string, directory = false) {
  const info = await lstat(path, { bigint: true });
  if (
    !sameNativePath(await realpath(path), path) ||
    (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)
  )
    return reject();
  return info.dev + "-" + info.ino;
}
function pendingMarker(path: string, evidenceId: string) {
  return path + "." + evidenceId + ".pending";
}

async function removePendingMarker(path: string) {
  try {
    await exactPath(path);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  await unlink(path);
}

async function writeMarker(path: string, value: Owner, expected?: string) {
  const temp = pendingMarker(path, value.evidenceId);
  const f = await open(temp, "wx", 0o600);
  let temporaryIdentity: string | undefined;
  const readIdentity = (name: string) =>
    exactPath(name).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  try {
    try {
      const info = await f.stat({ bigint: true });
      temporaryIdentity = info.dev + "-" + info.ino;
      await f.writeFile(JSON.stringify(value));
      await f.sync();
    } finally {
      await f.close();
    }
    if (
      (await readIdentity(path)) !== expected ||
      (await exactPath(temp)) !== temporaryIdentity
    )
      return reject();
    await rename(temp, path);
  } catch (error) {
    if (temporaryIdentity && (await readIdentity(temp)) === temporaryIdentity)
      await unlink(temp);
    throw error;
  }
  if ((await exactPath(path)) !== temporaryIdentity) return reject();
  return temporaryIdentity;
}

async function isOriginalLayer(layer: Layer) {
  try {
    await verifySealedReplica(layer.path, layer);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "Hyper-V staged disk is no longer sealed" ||
        error.message === "Hyper-V replica content changed")
    )
      return false;
    throw error;
  }
}

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// The durable owner binds raw, in-progress and sealed files to this exact
// archive selection. Only the sealed state can return a staged receipt.
export class HyperVRegistryStage {
  private busy = new Set<string>();
  constructor(
    private current: {
      installationId: string;
      runtimeIdentityId: string;
      storageRoots: readonly { path: string }[];
    },
    private storageAt: (
      path: string,
    ) => Promise<EngineStorageBacking | undefined>,
    private custody: Pick<HyperVLocalDriver, "withRegistryStageRelease">,
    private run = native,
  ) {}
  async exchange(raw: StageCommand): Promise<VmRuntimeExchangeResult> {
    const { selection: r } = raw;
    if (
      r.format !== "vhdx" ||
      r.members.length < 2 ||
      r.parentVersionIds.length !== 1 ||
      !z.uuid().safeParse(r.identity.allocationId).success
    )
      return { status: 422 };
    if (this.busy.has(r.replicaId)) return { status: 409 };
    this.busy.add(r.replicaId);
    try {
      return { status: 200, body: await this.execute(raw) };
    } catch {
      return { status: 409 };
    } finally {
      this.busy.delete(r.replicaId);
    }
  }
  private async execute({ selection: r, kind }: StageCommand) {
    const i = r.identity;
    if (
      i.runtimeIdentityId !== this.current.runtimeIdentityId ||
      i.installationId !== this.current.installationId
    )
      return reject();
    const roots = this.current.storageRoots.filter(
      ({ path }) =>
        "sha256:" + createHash("sha256").update(path).digest("hex") ===
        r.backingPathDigest,
    );
    const path = roots[0]?.path;
    if (roots.length !== 1 || !path || resolve(path) !== path) return reject();
    const storage = await this.storageAt(path);
    if (!storage || storage.path !== path || !storage.backingId)
      return reject();
    await exactPath(path, true);
    const base = join(path, ".hitchlet-hyperv-registry"),
      allocation = join(base, i.allocationId),
      root = join(allocation, r.replicaId);
    const { layers, workspace } = layout(r, root);
    const locationRef = layers.at(-1)!.path;
    const marker = join(root, "owner.json");
    let created = false;
    for (const directory of [base, allocation, root]) {
      if (kind === "prepare-stage") {
        try {
          await mkdir(directory, { mode: 0o700 });
          if (directory === root) created = true;
        } catch (e) {
          if (!(e instanceof Error && "code" in e && e.code === "EEXIST"))
            throw e;
        }
      }
      try {
        await exactPath(directory, true);
      } catch (e) {
        if (kind === "release-stage" && missing(e))
          return { kind: "absent", replicaId: r.replicaId, locationRef };
        throw e;
      }
    }
    const binding = hash({ storage, request: r });
    if (created)
      await writeMarker(marker, { binding, evidenceId: randomUUID() });
    let markerIdentity = await exactPath(marker);
    let owner = receipt.parse(JSON.parse(await readFile(marker, "utf8")));
    if (
      (await exactPath(marker)) !== markerIdentity ||
      owner.binding !== binding ||
      (owner.ids && owner.ids.length !== layers.length) ||
      (owner.resetting && (!owner.ids || owner.layers)) ||
      (owner.relinkId && !owner.ids) ||
      (owner.layers &&
        (!owner.ids ||
          owner.layers.length !== layers.length ||
          owner.layers.some(
            (l, index) =>
              l.path !== layers[index]?.path ||
              l.dataWriteGuid !== layers[index]?.dataWriteGuid,
          )))
    )
      return reject();
    await removePendingMarker(pendingMarker(marker, owner.evidenceId));
    const names = await readdir(root);
    const memberNames = r.members.map((m) => m.name);
    const partialNames = memberNames.map((name) =>
      archiveStagePartialName(owner.evidenceId, name),
    );
    const allowed = new Set(["owner.json", ...memberNames, ...partialNames]);
    const partials = partialNames.filter((name) => names.includes(name));
    if (
      names.some((name) => !allowed.has(name)) ||
      (partials.length && (owner.ids || kind === "accept-stage"))
    )
      return reject();
    const prepared = () => ({
      status: "prepared",
      root,
      locationRef,
      evidenceId: owner.evidenceId,
      transferId: owner.evidenceId,
    });
    if (kind === "prepare-stage" && !owner.ids) return prepared();

    const ids = await Promise.all(
      layers.map(async (l, index) => {
        if (
          (kind === "release-stage" ||
            (kind === "prepare-stage" && owner.resetting && index > 0)) &&
          !names.includes(memberNames[index]!)
        )
          return null;
        const id = await exactPath(l.path);
        if (owner.ids && id !== owner.ids[index]) return reject();
        return id;
      }),
    );
    const assertOwner = async () => {
      if (
        (await exactPath(marker)) !== markerIdentity ||
        (await this.storageAt(path))?.backingId !== storage.backingId
      )
        return reject();
    };
    if (kind === "prepare-stage" && !owner.layers) {
      const base = layers[0] ?? reject();
      await verifySealedReplica(base.path, base);
      if (
        owner.resetting ||
        !(await Promise.all(layers.slice(1).map(isOriginalLayer))).every(
          Boolean,
        )
      ) {
        // The native attempt can have changed any differencing layer. Persist
        // the reset before discarding only these unaccepted, identified files.
        // The next prepare resumes an interrupted reset, retaining the base,
        // then the authenticated downloader supplies the original children.
        await assertOwner();
        if (!owner.resetting) {
          owner = { ...owner, resetting: true };
          markerIdentity = await writeMarker(marker, owner, markerIdentity);
        }
        for (let index = layers.length - 1; index > 0; index--) {
          const layer = layers[index]!;
          const id = ids[index];
          if (!id) continue;
          await assertOwner();
          if ((await exactPath(layer.path)) !== id) return reject();
          await chmod(layer.path, 0o600);
          if ((await exactPath(layer.path)) !== id) return reject();
          await unlink(layer.path);
        }
        await assertOwner();
        if ((await exactPath(base.path)) !== ids[0]) return reject();
        for (const layer of layers.slice(1)) {
          const present = await lstat(layer.path).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
          if (present) return reject();
        }
        owner = { binding, evidenceId: owner.evidenceId };
        await writeMarker(marker, owner, markerIdentity);
      }
      return prepared();
    }
    if (kind === "release-stage") {
      const pending = await Promise.all(
        partials.map(async (name) => {
          const part = join(root, name);
          return { part, id: await exactPath(part) };
        }),
      );
      return this.custody.withRegistryStageRelease(i, locationRef, async () => {
        await assertOwner();
        for (const [index, l] of layers.entries()) {
          if (!ids[index]) continue;
          if ((await exactPath(l.path)) !== ids[index]) return reject();
          if (owner.layers)
            await verifySealedReplica(l.path, owner.layers[index] ?? reject());
        }
        for (const [index, l] of [...layers.entries()].reverse()) {
          if (!ids[index]) continue;
          if ((await exactPath(l.path)) !== ids[index]) return reject();
          await chmod(l.path, 0o600);
          try {
            await unlink(l.path);
          } catch (error) {
            if (owner.layers && (await exactPath(l.path)) === ids[index])
              await chmod(l.path, 0o400);
            throw error;
          }
        }
        for (const { part, id } of pending) {
          if ((await exactPath(part)) !== id) return reject();
          await chmod(part, 0o600);
          if ((await exactPath(part)) !== id) return reject();
          await unlink(part);
        }
        if (
          (await exactPath(marker)) !== markerIdentity ||
          (await readdir(root)).length !== 1
        )
          return reject();
        await unlink(marker);
        await rmdir(root);
        return {
          kind: "absent",
          replicaId: r.replicaId,
          locationRef,
          evidenceId: owner.evidenceId,
        };
      });
    }
    if (owner.resetting) return reject();
    let guard: RelinkGuard | undefined;
    if (!owner.layers) {
      const originals = ids.map((id) => id ?? reject());
      for (const [index, l] of layers.entries()) {
        if ((await exactPath(l.path)) !== originals[index]) return reject();
        if (!owner.ids) await chmod(l.path, 0o400);
        await verifySealedReplica(l.path, l);
        if ((await exactPath(l.path)) !== originals[index]) return reject();
      }
      await assertOwner();
      const relinkId = owner.relinkId ?? randomUUID();
      if (!owner.relinkId) {
        owner = { ...owner, ids: originals, relinkId };
        markerIdentity = await writeMarker(marker, owner, markerIdentity);
      }
      guard = {
        path: marker,
        binding,
        evidenceId: owner.evidenceId,
        relinkId,
        ids: originals,
      };
    }
    const result = files.parse(
      await this.run(owner.layers ?? layers, workspace, !owner.layers, guard),
    );
    if (
      result.length !== layers.length ||
      (owner.layers && hash(result) !== hash(owner.layers))
    )
      return reject();
    for (const [idx, l] of result.entries()) {
      const original = layers[idx]!;
      if (
        l.path !== original.path ||
        l.dataWriteGuid !== original.dataWriteGuid ||
        (!idx && l.digest !== original.digest) ||
        (await exactPath(l.path)) !== ids[idx]
      )
        return reject();
      await verifySealedReplica(l.path, l);
    }
    await assertOwner();
    const chargedBytes = sizeBytes.parse(
      result.reduce((sum, l) => sum + l.sizeBytes, 0),
    );
    if (!owner.layers)
      await writeMarker(marker, { ...owner, layers: result }, markerIdentity);
    return {
      status: "staged",
      replicaId: r.replicaId,
      locationRef,
      chargedBytes,
      evidenceId: owner.evidenceId,
      nativeIdentity: hash({ binding, layers: result }),
      layers: result.map(({ sizeBytes: _, ...l }) => l),
      ...(workspace && { workspace }),
    };
  }
}
