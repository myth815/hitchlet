import { DockerCheckoutMaintenance } from "./docker-checkout-maintenance.js";
import type {
  RuntimeDockerCheckoutMaintenanceRequest,
  RuntimeDockerCheckoutMaintenanceResult,
} from "@hitchlet/contracts/internal";
import {
  access,
  lstat,
  readFile,
  realpath,
  statfs,
  mkdir,
} from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, resolve } from "node:path";
import {
  engineWorkspaceDirectory,
  runtimeStorageRequestSchema,
  type RuntimeEngineWorkspaceRequest,
  type RuntimeEngineWorkspaceResult,
  runtimeStorageResultSchema,
  storageRootSchema,
  workspaceMountFactSchema,
  type RuntimeStorageRequest,
  type RuntimeStorageResult,
  type StorageRoot,
} from "@hitchlet/contracts/internal";
import { hash } from "./canonical.js";
import { DockerCheckoutWorkspaces } from "@hitchlet/provider-docker/checkout-workspaces";
import type {
  RuntimeDockerCheckoutRequest,
  RuntimeDockerCheckoutResult,
} from "@hitchlet/contracts/internal";
import { EngineWorkspaceDirectories } from "./engine-workspaces.js";
import { parseMountInfo, type MountInfoEntry } from "./mount-info.js";

/** Read-only host facts. Deployment roots and mount credentials are administrator
 * controlled; requests cannot mount/unmount, create directories, or run commands. */
export class RuntimeStorageFacts {
  private readonly roots: StorageRoot[];
  private readonly workspaces: EngineWorkspaceDirectories | undefined;
  private readonly checkoutWorkspaces = new Map<
    string,
    DockerCheckoutWorkspaces
  >();
  constructor(
    private readonly identity: {
      installationId: string;
      runtimeIdentityId: string;
      nativeEngineId: string;
    },
    roots: readonly StorageRoot[],
    private readonly engine: {
      assertEngine(): Promise<string>;
      imageStoreRoot(): Promise<string>;
      checkoutTransport?(): ReturnType<
        import("./engine.js").LocalEngine["checkoutTransport"]
      >;
      workspaceVolume?(
        name: string,
      ): ReturnType<import("./engine.js").LocalEngine["workspaceVolume"]>;
      ownedInventory?(
        installationId: string,
      ): Promise<NonNullable<RuntimeStorageResult["inventory"]>>;
    },
    private readonly mountInfo = () => readFile("/proc/self/mountinfo", "utf8"),
    private readonly now = Date.now,
    private readonly hostMountInfo = () =>
      readFile("/proc/1/mountinfo", "utf8"),
    private readonly controllerEpoch = () => 0,
    private readonly workspaceMountFactsDirectory?: string,
  ) {
    this.roots = roots.map((r) => storageRootSchema.parse(r));
    if (engine.workspaceVolume) {
      this.workspaces = new EngineWorkspaceDirectories(
        engine.workspaceVolume.bind(engine),
        async (path) => {
          const roots = parseMountInfo(await this.hostMountInfo());
          if (roots.some((mount) => inside(path, mount.point)))
            throw new Error("Workspace contains a live host mount");
        },
      );
    }
  }
  async inspect(input: RuntimeStorageRequest): Promise<RuntimeStorageResult> {
    const request = runtimeStorageRequestSchema.parse(input);
    if (
      request.installationId !== this.identity.installationId ||
      request.runtimeIdentityId !== this.identity.runtimeIdentityId ||
      request.nativeEngineId !== this.identity.nativeEngineId
    )
      throw new Error("Storage identity mismatch");
    if ((await this.engine.assertEngine()) !== request.nativeEngineId)
      throw new Error("Engine changed");
    const info = parseMountInfo(await this.mountInfo());
    const hostInfo = parseMountInfo(await this.hostMountInfo());
    const mounts = [];
    for (const mount of request.mounts) {
      const root = this.roots.find(
        (r) =>
          r.sourceRef === mount.approvedSourceRef &&
          r.protocol === mount.protocol &&
          r.secretVersionRef === mount.secretVersionRef,
      );
      if (!root)
        throw new Error(
          "Storage root/revision secret is not approved on this runtime",
        );
      const source = resolve(root.sourceRef, mount.authorizedSubpath);
      const rootReal = await realpath(root.sourceRef),
        sourceReal = await realpath(source);
      if (
        rootReal !== root.sourceRef ||
        sourceReal !== source ||
        !inside(rootReal, sourceReal) ||
        !inside(root.mountPoint, rootReal)
      )
        throw new Error("Storage path escaped approved root");
      // Refuse symlinks even when they point back inside the root: bind source
      // resolution is deterministic. Deployment must also protect all ancestor
      // directories from tenant rename/write; lstat does not eliminate TOCTOU.
      let cursor = root.sourceRef;
      for (const part of mount.authorizedSubpath.split("/")) {
        cursor = join(cursor, part);
        const facts = await lstat(cursor);
        if (facts.isSymbolicLink() || !facts.isDirectory())
          throw new Error("Storage source is not a stable directory");
      }
      const active = selectMount(info, sourceReal);
      const submountPrefix =
        root.localSubmountPrefix === undefined
          ? null
          : resolve(rootReal, root.localSubmountPrefix);
      const usesSubmount =
        submountPrefix !== null && inside(submountPrefix, sourceReal);
      // A dynamic child does not replace the configured parent's trust anchor.
      const configured = usesSubmount ? selectMount(info, rootReal) : active;
      if (
        !configured ||
        configured.point !== root.mountPoint ||
        configured.source !== root.mountSource
      )
        throw new Error("Approved storage mount is absent or replaced");
      if (
        !active ||
        (usesSubmount &&
          (active.fs !== "ext4" ||
            active.root !== "/" ||
            active.device === configured.device ||
            !inside(submountPrefix!, active.point)))
      )
        throw new Error("Approved ext4 submount is absent or replaced");
      if (
        root.protocol === "nfs"
          ? !["nfs", "nfs4"].includes(active.fs)
          : root.protocol === "smb"
            ? active.fs !== "cifs"
            : [
                "nfs",
                "nfs4",
                "cifs",
                "overlay",
                "proc",
                "sysfs",
                "tmpfs",
              ].includes(active.fs)
      )
        throw new Error("Storage filesystem protocol mismatch");
      await assertProtectedAncestors(sourceReal);
      const hostMount = assertHostMapping(info, hostInfo, sourceReal);
      const workspaceMount = usesSubmount
        ? await this.readWorkspaceMountFact(hostMount)
        : undefined;
      const facts = await lstat(sourceReal, { bigint: true });
      mounts.push({
        grantId: mount.grantId,
        resolvedSourceRef: sourceReal,
        sourceValidationEvidenceId: hash({
          grantId: mount.grantId,
          revisionId: mount.revisionId,
          root,
          source: sourceReal,
          dev: String(facts.dev),
          ino: String(facts.ino),
          hostMount: {
            id: hostMount.id,
            device: hostMount.device,
            root: hostMount.root,
            point: hostMount.point,
            source: hostMount.source,
            fs: hostMount.fs,
          },
          ...(workspaceMount === undefined ? {} : { workspaceMount }),
        }),
      });
    }
    const imageRoot = await this.engine.imageStoreRoot();
    if ((await realpath(imageRoot)) !== imageRoot)
      throw new Error("Image store path is not stable");
    const imageMount = selectMount(info, imageRoot);
    if (!imageMount || ["overlay", "tmpfs"].includes(imageMount.fs))
      throw new Error(
        "Host Docker image store filesystem is not visible to Agent",
      );
    assertHostMapping(info, hostInfo, imageRoot);
    const capacity = await statfs(imageRoot);
    if (request.inventory && !this.engine.ownedInventory)
      throw new Error("Runtime inventory unsupported");
    return runtimeStorageResultSchema.parse({
      ...this.identity,
      requestId: request.requestId,
      observedAtMs: this.now(),
      controllerEpoch: this.controllerEpoch(),
      inventory: request.inventory
        ? await this.engine.ownedInventory!(request.installationId)
        : null,
      imageStore: {
        root: imageRoot,
        availableMiB: Math.floor(
          (Number(capacity.bavail) * Number(capacity.bsize)) / 1048576,
        ),
      },
      mounts,
    });
  }

  async engineWorkspace(
    request: RuntimeEngineWorkspaceRequest,
  ): Promise<RuntimeEngineWorkspaceResult> {
    if (
      request.installationId !== this.identity.installationId ||
      request.runtimeIdentityId !== this.identity.runtimeIdentityId ||
      request.nativeEngineId !== this.identity.nativeEngineId ||
      !this.workspaces
    )
      throw new Error("Workspace engine identity mismatch");
    if ((await this.engine.assertEngine()) !== this.identity.nativeEngineId)
      throw new Error("Workspace native Engine changed");

    const location =
      request.action === "probe" ? request.location : request.storage;
    const approved = this.roots.find(
      (root) =>
        root.sourceRef === resolve(location.path) &&
        (root.protocol === "local" ? "local" : "nas") === location.kind,
    );
    if (
      !approved ||
      (await realpath(approved.sourceRef)) !== approved.sourceRef
    )
      throw new Error("Engine workspace location is not an approved directory");
    const path = approved.sourceRef;
    await assertProtectedAncestors(path);
    // A tenant must not be able to move the provider-owned namespace directory.
    const directory = await lstat(path, { bigint: true });
    if (
      !directory.isDirectory() ||
      (directory.mode & 0o022n) !== 0n ||
      (directory.uid === 1000n && (directory.mode & 0o200n) !== 0n)
    )
      throw new Error("Storage workspace parent is not protected");
    const info = parseMountInfo(await this.mountInfo());
    const host = parseMountInfo(await this.hostMountInfo());
    const active = assertHostMapping(info, host, path);
    if (
      active.point !== approved.mountPoint ||
      active.source !== approved.mountSource ||
      (approved.protocol === "nfs"
        ? !["nfs", "nfs4"].includes(active.fs)
        : approved.protocol === "smb"
          ? active.fs !== "cifs"
          : [
              "nfs",
              "nfs4",
              "cifs",
              "overlay",
              "proc",
              "sysfs",
              "tmpfs",
            ].includes(active.fs))
    )
      throw new Error("Engine workspace storage is absent or replaced");
    const backingId = hash({
      path,
      device: String(directory.dev),
      inode: String(directory.ino),
      mount: {
        device: active.device,
        filesystem: active.fs,
        source: active.source,
        root: active.root,
        point: active.point,
      },
    }).slice("sha256:".length);
    const binding = { ...this.identity, requestId: request.requestId };
    if (request.action === "probe") {
      await access(path, constants.W_OK);
      const disk = await statfs(path);
      return {
        ...binding,
        action: "probe",
        location: { kind: location.kind, path, backingId },
        availableMiB: Math.floor((disk.bavail * disk.bsize) / 1048576),
      };
    }
    if (request.storage.backingId !== backingId)
      throw new Error("Frozen Engine workspace backing changed");
    if (request.project && !request.owner.name.endsWith("-workspace"))
      throw new Error("Only the workload volume can carry a project disk");
    if (request.project && request.action === "prepare") {
      if (!("directory" in request.project.base))
        throw new Error("Docker workspace requires a staged directory");
      const lower = request.project.base.directory;
      const approvedMother = this.roots.find(
        (root) => root.sourceRef === lower,
      );
      const agentMount = selectMount(info, lower);
      const hostMount = assertHostMapping(info, host, lower);
      if (
        !approvedMother ||
        hostMount.point !== approvedMother.mountPoint ||
        hostMount.source !== approvedMother.mountSource ||
        !agentMount?.options.includes("ro") ||
        !hostMount.options.includes("ro") ||
        !(await lstat(lower)).isDirectory() ||
        (await realpath(lower)) !== lower
      )
        throw new Error(
          "Project mother is not a registered read-only host mount",
        );
      await assertProtectedAncestors(lower);
    }
    const data = engineWorkspaceDirectory(
      path,
      request.runtimeIdentityId,
      request.owner.name,
    );
    const present = await this.workspaces.perform(request, data);
    return {
      ...binding,
      action: request.action,
      backingId,
      name: request.owner.name,
      present,
    };
  }

  private readonly maintenancePending = new Map<
    string,
    Promise<RuntimeDockerCheckoutMaintenanceResult>
  >();
  async checkoutMaintenance(
    request: RuntimeDockerCheckoutMaintenanceRequest,
  ): Promise<RuntimeDockerCheckoutMaintenanceResult> {
    const {
      action,
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      storage,
    } = request;
    if (storage.kind !== "local" || !this.engine.checkoutTransport)
      throw Error("Docker checkout maintenance runtime unavailable");
    const observed = await this.engineWorkspace({
      action: "probe",
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      location: { kind: storage.kind, path: storage.path },
    });
    if (
      observed.action !== "probe" ||
      observed.location.backingId !== storage.backingId ||
      !/^[a-zA-Z0-9-]{1,128}$/u.test(runtimeIdentityId)
    )
      throw Error("Docker checkout maintenance backing changed");
    const root = join(storage.path, ".hitchlet-checkout-" + runtimeIdentityId);
    const key =
      action === "checkout.qualify"
        ? request.challenge.verificationId
        : request.grantId;
    const previous = this.maintenancePending.get(key);
    if (previous) throw Error("Docker checkout maintenance already executing");
    const worker = new DockerCheckoutMaintenance(
      this.engine.checkoutTransport(),
      root,
      this.hostMountInfo,
    );
    const result = {
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      storage,
    };
    const run = (async (): Promise<RuntimeDockerCheckoutMaintenanceResult> =>
      action === "checkout.qualify"
        ? { ...result, action, receipt: await worker.qualify(request) }
        : {
            ...result,
            action,
            grantId: request.grantId,
            evidenceId: await worker.reclaim(request),
            absent: true,
          })();
    this.maintenancePending.set(key, run);
    return run.finally(() => {
      if (this.maintenancePending.get(key) === run)
        this.maintenancePending.delete(key);
    });
  }

  async checkoutWorkspace(
    request: RuntimeDockerCheckoutRequest,
  ): Promise<RuntimeDockerCheckoutResult> {
    const {
      action,
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      storage,
      fence,
      input,
    } = request;
    if (storage.kind !== "local" || !this.engine.workspaceVolume)
      throw Error("Checkout requires qualified local overlay storage");
    const observed = await this.engineWorkspace({
      action: "probe",
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      location: { kind: storage.kind, path: storage.path },
    });
    if (
      observed.action !== "probe" ||
      observed.location.backingId !== storage.backingId
    )
      throw Error("Frozen checkout backing changed");
    if (!/^[a-zA-Z0-9-]{1,128}$/u.test(runtimeIdentityId))
      throw Error("Invalid checkout runtime identity");
    const root = join(storage.path, ".hitchlet-checkout-" + runtimeIdentityId);
    await mkdir(root, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    const info = await lstat(root);
    if (
      !info.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      (await realpath(root)) !== root
    )
      throw Error("Checkout root is not private");
    const verifyVolume = async (
      f: typeof fence,
      w: typeof input,
      requireAbsent: boolean,
    ) => {
      const volume = await this.engine.workspaceVolume!(w.volumeName);
      if (requireAbsent && volume) throw Error("Checkout volume still exists");
      if (
        volume &&
        (volume.labels["io.hitchlet.installation"] !== installationId ||
          volume.labels["io.hitchlet.allocation"] !== f.allocationId ||
          volume.labels["io.hitchlet.generation"] !== String(f.generation) ||
          volume.labels["io.hitchlet.workspace-slot"] !== w.slotId ||
          volume.labels["io.hitchlet.workspace-parent"] !== w.versionId ||
          !volume.mountpoint)
      )
        throw Error("Checkout volume ownership changed");
      const branch = join(
        root,
        "branches",
        f.allocationId.toLowerCase() + "-" + w.slotId.toLowerCase(),
      );
      const host = parseMountInfo(await this.hostMountInfo());
      const nativeMount = join(
        await this.engine.imageStoreRoot(),
        "volumes",
        w.volumeName,
        "_data",
      );
      if (
        host.some(
          (m) =>
            inside(branch, m.point) ||
            inside(nativeMount, m.point) ||
            (volume?.mountpoint && inside(volume.mountpoint, m.point)),
        )
      )
        throw Error("Checkout workspace is still mounted");
    };
    let workspaces = this.checkoutWorkspaces.get(root);
    if (!workspaces) {
      workspaces = new DockerCheckoutWorkspaces(
        root,
        (f, w) => verifyVolume(f, { ...w, lowerDirs: [...w.lowerDirs] }, false),
        (f, w) => verifyVolume(f, { ...w, lowerDirs: [...w.lowerDirs] }, true),
      );
      this.checkoutWorkspaces.set(root, workspaces);
    }
    const result = {
      requestId,
      installationId,
      runtimeIdentityId,
      nativeEngineId,
      storage,
    };
    if (action === "checkout.prepare") {
      for (const lower of input.lowerDirs) {
        // A selected previous protected replica or registered read-only mother.
        const replicaPrefix = join(root, "replicas") + "/";
        if (lower === join(root, "blank")) {
          await mkdir(lower, { mode: 0o555 }).catch(
            (e: NodeJS.ErrnoException) => {
              if (e.code !== "EEXIST") throw e;
            },
          );
          const blank = await lstat(lower);
          if (
            !blank.isDirectory() ||
            blank.uid !== process.getuid?.() ||
            (blank.mode & 0o222) !== 0 ||
            (await realpath(lower)) !== lower
          )
            throw Error("Checkout blank lower changed");
        } else if (lower.startsWith(replicaPrefix)) {
          const rel = lower.slice(replicaPrefix.length),
            [id, leaf] = rel.split("/");
          if (
            !id ||
            leaf !== "upper" ||
            rel !== id + "/upper" ||
            (!(await workspaces.inspectReplica(id)) &&
              !(await workspaces.inspectStagedReplica(
                id,
                runtimeIdentityId,
                storage.path,
              )))
          )
            throw Error("Unverified checkout replica");
        } else {
          const approved = this.roots.find((r) => r.sourceRef === lower);
          const agent = parseMountInfo(await this.mountInfo()),
            host = parseMountInfo(await this.hostMountInfo());
          const mount = assertHostMapping(agent, host, lower);
          if (
            !approved ||
            mount.point !== approved.mountPoint ||
            mount.source !== approved.mountSource ||
            !mount.options.includes("ro") ||
            !selectMount(agent, lower)?.options.includes("ro")
          )
            throw Error(
              "Checkout mother is not a registered read-only host mount",
            );
          await assertProtectedAncestors(lower);
        }
      }
      return {
        ...result,
        action,
        branch: await workspaces.prepareWorkspace(fence, input),
      };
    }
    if (action === "checkout.inspect") {
      const branch = await workspaces.inspectWorkspace(fence, input);
      return { ...result, action, ...(branch && { branch }) };
    }
    if (action === "checkout.protect")
      return {
        ...result,
        action,
        ...(await workspaces.protectWorkspace(
          fence,
          input,
          request.target,
          request.stopPointId,
        )),
      };
    await workspaces.settleWorkspace(fence, input, request.transfer);
    return { ...result, action, settled: true };
  }

  private async readWorkspaceMountFact(mount: MountInfoEntry) {
    const directory = this.workspaceMountFactsDirectory;
    if (!directory || (await realpath(directory)) !== directory)
      throw new Error(
        "Workspace mount facts directory is not configured or stable",
      );
    await assertProtectedAncestors(directory);
    const directoryFacts = await lstat(directory, { bigint: true });
    if (
      !directoryFacts.isDirectory() ||
      directoryFacts.uid !== 0n ||
      (directoryFacts.mode & 0o777n) !== 0o700n
    )
      throw new Error("Workspace mount facts directory is not root-owned 0700");
    // Matches the maintenance producer's raw UTF-8 mount-point filename.
    const file = join(
      directory,
      createHash("sha256").update(mount.point, "utf8").digest("hex") + ".json",
    );
    const before = await lstat(file, { bigint: true });
    if (
      !before.isFile() ||
      before.uid !== 0n ||
      (before.mode & 0o777n) !== 0o600n
    )
      throw new Error("Workspace mount fact is not a root-owned 0600 file");
    const record = workspaceMountFactSchema.parse(
      JSON.parse(await readFile(file, "utf8")),
    );
    if (
      record.mountPoint !== mount.point ||
      record.mountSource !== mount.source ||
      record.filesystem !== mount.fs ||
      record.hostMountId !== mount.id ||
      record.mountDevice !== mount.device
    )
      throw new Error(
        "Workspace mount fact does not match the current host mount",
      );
    // The backing image may live on a separate approved NFS filesystem. Read
    // metadata through the same Host bind, never image bytes or a second mount.
    const backing = await lstat(record.backingFile, { bigint: true });
    if (
      !backing.isFile() ||
      (await realpath(record.backingFile)) !== record.backingFile ||
      String(backing.dev) !== record.backingDevice ||
      String(backing.ino) !== record.backingInode
    )
      throw new Error("Workspace backing image is absent or replaced");
    const [after, backingAfter] = await Promise.all([
      lstat(file, { bigint: true }),
      lstat(record.backingFile, { bigint: true }),
    ]);
    if (
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      backingAfter.dev !== backing.dev ||
      backingAfter.ino !== backing.ino
    )
      throw new Error(
        "Workspace mount fact or backing image changed during inspection",
      );
    return record;
  }
}
function inside(root: string, path: string) {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith("../") && rel !== ".." && !rel.startsWith("/"))
  );
}
function selectMount(rows: MountInfoEntry[], path: string) {
  return rows
    .filter((m) => inside(m.point, path))
    .sort((a, b) => b.point.length - a.point.length)[0];
}

function assertHostMapping(
  self: MountInfoEntry[],
  host: MountInfoEntry[],
  path: string,
) {
  const a = selectMount(self, path),
    b = selectMount(host, path);
  if (
    !a ||
    !b ||
    a.device !== b.device ||
    a.fs !== b.fs ||
    a.source !== b.source ||
    resolve(a.root, relative(a.point, path)) !==
      resolve(b.root, relative(b.point, path))
  )
    throw new Error("Agent path does not map to the daemon host directory");
  return b;
}

/** The shipped node-ssh recipe runs tenant sessions as uid/gid 1000. A bind
 * source's ancestor must not let that tenant rename its next path component.
 * Group-write (including an ACL write mask) is conservatively rejected.
 * Administrator/root changes remain a deployment trust boundary. */
async function assertProtectedAncestors(source: string) {
  const parts = source.split("/").filter(Boolean);
  let parent = "/";
  for (const part of parts) {
    const child = join(parent, part),
      [directory, next] = await Promise.all([
        lstat(parent, { bigint: true }),
        lstat(child, { bigint: true }),
      ]);
    if (
      directory.isSymbolicLink() ||
      next.isSymbolicLink() ||
      !directory.isDirectory()
    )
      throw new Error("Unstable storage ancestor");
    const mode = Number(directory.mode),
      tenantCanWrite =
        !!(mode & 2) ||
        (directory.uid === 1000n && !!(mode & 128)) ||
        !!(mode & 16);
    const stickyProtected =
      !!(mode & 512) && directory.uid !== 1000n && next.uid !== 1000n;
    if (tenantCanWrite && !stickyProtected)
      throw new Error("Tenant-writable storage ancestor is not approved");
    parent = child;
  }
}
