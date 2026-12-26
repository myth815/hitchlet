import {
  chown,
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
import {
  dockerProjectWorkspace,
  type RuntimeEngineWorkspaceRequest,
} from "@hitchlet/contracts/internal";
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
    const key = request.project
      ? dockerProjectWorkspace(
          request.storage.path,
          request.runtimeIdentityId,
          request.owner.name,
          request.project,
        ).retained
      : data;
    const previous = this.pending.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.reconcile(request, data));
    const pending = next.catch(() => undefined);
    this.pending.set(key, pending);
    return next.finally(() => {
      if (this.pending.get(key) === pending) this.pending.delete(key);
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
      ...(request.project ? { projectId: request.project.id } : {}),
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
      await writeMarker(marker, owner);
    } else if (recorded !== owner) {
      throw new Error("Workspace owner or storage revision changed");
    }

    if (request.project) {
      const projectRequest = { ...request, project: request.project };
      if (request.action === "prepare") {
        await this.prepareProject(projectRequest, owner);
      } else if (request.action === "remove") {
        await this.removeProject(projectRequest, owner);
        await unlink(marker);
        await rmdir(container);
      }
      return request.action !== "remove";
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

  private async prepareProject(
    request: ProjectRequest,
    lease: string,
  ): Promise<void> {
    const { paths, marker, loan, binding } = projectDirectories(request);
    await privateDirectory(dirname(paths.retained), true);
    await privateDirectory(paths.retained, true);
    const definition = await readMarker(marker);
    const borrower = await readMarker(loan);
    if (definition === undefined) {
      if (
        request.project.source === "saved" ||
        (await readdir(paths.retained)).length !== 0
      )
        throw new Error("Saved project disk is absent");
      await writeMarker(marker, binding);
    } else if (definition !== binding) {
      throw new Error(
        "Project disk owner, mother version or storage backing changed",
      );
    }

    const upperExists = await dataDirectory(paths.upper);
    if (
      request.project.source === "saved"
        ? !upperExists
        : upperExists && borrower !== lease
    )
      throw new Error("Project disk source does not match its retained state");
    if (borrower === undefined) await writeMarker(loan, lease);
    else if (borrower !== lease) throw new Error("Project disk is in use");
    if (!upperExists) {
      await mkdir(paths.upper, { mode: 0o755 });
    }
    if (request.project.source === "new" && process.getuid?.() === 0)
      await chown(paths.upper, 1000, 1000);
    await mkdir(paths.work, { mode: 0o700 }).catch(rethrowUnlessExists);
    await dataDirectory(paths.work);
  }

  private async removeProject(
    request: ProjectRequest,
    lease: string,
  ): Promise<void> {
    const { paths, marker, loan, binding } = projectDirectories(request);
    await this.assertNotMounted(dirname(paths.work));
    if (
      !(await privateDirectory(dirname(paths.retained), false)) ||
      !(await privateDirectory(paths.retained, false))
    ) {
      await rmdir(paths.work).catch(missing);
      return;
    }
    const definition = await readMarker(marker);
    const borrower = await readMarker(loan);
    if (
      (definition !== undefined && definition !== binding) ||
      (borrower !== undefined && borrower !== lease)
    ) {
      if (await dataDirectory(paths.work))
        throw new Error("Project disk ownership changed while attached");
      return;
    }
    const upperExists = await dataDirectory(paths.upper);
    await rm(paths.work, { recursive: true, force: true });
    // A retry after a completed save never erases a detached upper layer.
    if (borrower === undefined && upperExists) return;
    if (request.project.disposition === "save" && upperExists) {
      await unlink(loan);
      return;
    }
    if (
      definition === undefined &&
      (await readdir(paths.retained)).length !== 0
    )
      throw new Error("Untracked project disk contents");
    await this.assertNotMounted(paths.retained);
    if (upperExists) await rm(paths.upper, { recursive: true, force: true });
    if (borrower !== undefined) await unlink(loan);
    if (definition !== undefined) await unlink(marker);
    await rmdir(paths.retained);
  }
}

type ProjectRequest = Workspace & {
  project: NonNullable<Workspace["project"]>;
};

function projectDirectories(request: ProjectRequest) {
  const project = request.project;
  const paths = dockerProjectWorkspace(
    request.storage.path,
    request.runtimeIdentityId,
    request.owner.name,
    project,
  );
  return {
    paths,
    marker: join(paths.retained, "project.json"),
    loan: join(paths.retained, "active.json"),
    binding: canonical({
      installationId: request.installationId,
      runtimeIdentityId: request.runtimeIdentityId,
      storage: request.storage,
      id: project.id,
      consumerId: project.consumerId,
      base: project.base,
    }),
  };
}

function matchesVolume(
  volume: VolumeProof | undefined,
  request: Workspace,
  data: string,
): boolean {
  const options = request.project
    ? dockerProjectWorkspace(
        request.storage.path,
        request.runtimeIdentityId,
        request.owner.name,
        request.project,
      ).options
    : { device: data, o: "bind", type: "none" };
  return (
    volume?.name === request.owner.name &&
    volume.driver === "local" &&
    volume.options.device === options.device &&
    volume.options.o === options.o &&
    volume.options.type === options.type &&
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

async function dataDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(missing);
  if (info && !info.isDirectory())
    throw new Error("Workspace data directory was replaced");
  return info !== undefined;
}

function writeMarker(path: string, value: string): Promise<void> {
  return writeFile(path, value, { flag: "wx", mode: 0o600, flush: true });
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
