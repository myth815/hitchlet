import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RuntimeEngineWorkspaceRequest } from "@hitchlet/contracts/internal";
import { canonical } from "./canonical.js";

type Workspace = Exclude<RuntimeEngineWorkspaceRequest, { action: "probe" }>;
type VolumeProof = {
  name: string;
  labels: Record<string, unknown>;
  driver: string;
  options: Record<string, unknown>;
};

/** Owns the native directory behind a bind-backed Docker local volume. */
export class EngineWorkspaceDirectories {
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(
    private readonly readVolume: (
      name: string,
    ) => Promise<VolumeProof | undefined>,
    private readonly assertNotMounted: (path: string) => Promise<void>,
  ) {}

  perform(request: Workspace, data: string): Promise<boolean> {
    const previous = this.pending.get(data) ?? Promise.resolve();
    const next = previous.then(() => this.reconcile(request, data));
    const pending = next.catch(() => undefined);
    this.pending.set(data, pending);
    return next.finally(() => {
      if (this.pending.get(data) === pending) this.pending.delete(data);
    });
  }

  private async reconcile(request: Workspace, data: string): Promise<boolean> {
    const container = dirname(data);
    const namespace = dirname(container);
    const marker = join(container, "owner.json");
    const owner = canonical({
      installationId: request.installationId,
      runtimeIdentityId: request.runtimeIdentityId,
      storage: request.storage,
      volume: request.owner,
    });
    if (request.action !== "inspect") {
      const native = await this.readVolume(request.owner.name);
      if (
        request.action === "remove"
          ? native !== undefined
          : !matchesVolume(native, request, data)
      )
        throw new Error(
          "Docker volume state does not authorize the workspace action",
        );
    }
    if (request.action === "prepare") {
      await privateDirectory(dirname(namespace), true);
      await privateDirectory(namespace, true);
      await privateDirectory(container, true);
    } else {
      // Never descend through a replaced parent, even if the target is absent.
      if (
        !(await privateDirectory(dirname(namespace), false)) ||
        !(await privateDirectory(namespace, false)) ||
        !(await privateDirectory(container, false))
      )
        return false;
    }
    const recorded = await readMarker(marker);
    if (recorded === undefined) {
      if ((await readdir(container)).length !== 0)
        throw new Error("Untracked workspace contents");
      if (request.action === "remove") {
        await rmdir(container);
        return false;
      }
      if (request.action === "inspect") return true; // Owned namespace contains an unfinished preparation.
      await writeFile(marker, owner, { flag: "wx", mode: 0o600 });
    } else if (recorded !== owner) {
      throw new Error("Workspace owner or storage revision changed");
    }

    if (request.action === "prepare") {
      await mkdir(data).catch(rethrowUnlessExists);
      await dataDirectory(data);
      return true;
    }
    if (request.action === "remove") {
      await this.assertNotMounted(container);
      await dataDirectory(data);
      await rm(data, { recursive: true, force: true });
      await unlink(marker);
      await rmdir(container);
      return false;
    }
    await dataDirectory(data);
    return true;
  }
}

function matchesVolume(
  volume: VolumeProof | undefined,
  request: Workspace,
  data: string,
): boolean {
  return (
    volume?.name === request.owner.name &&
    volume.driver === "local" &&
    volume.options.device === data &&
    volume.options.o === "bind" &&
    volume.options.type === "none" &&
    volume.labels["io.hitchlet.installation"] === request.installationId &&
    volume.labels["io.hitchlet.allocation"] === request.owner.allocationId &&
    volume.labels["io.hitchlet.generation"] ===
      String(request.owner.generation) &&
    volume.labels["io.hitchlet.contract"] === request.owner.contractHash
  );
}

async function privateDirectory(
  path: string,
  create: boolean,
): Promise<boolean> {
  if (create) await mkdir(path, { mode: 0o700 }).catch(rethrowUnlessExists);
  const info = await lstat(path).catch(missing);
  if (!info) return false;
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw new Error("Workspace control directory is not private");
  return true;
}

async function dataDirectory(path: string): Promise<void> {
  const info = await lstat(path).catch(missing);
  if (info && !info.isDirectory())
    throw new Error("Workspace data directory was replaced");
}

async function readMarker(path: string): Promise<string | undefined> {
  const info = await lstat(path).catch(missing);
  if (!info) return undefined;
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    info.size > 4096
  )
    throw new Error("Invalid workspace ownership marker");
  return readFile(path, "utf8");
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}
function rethrowUnlessExists(error: NodeJS.ErrnoException): void {
  if (error.code !== "EEXIST") throw error;
}
