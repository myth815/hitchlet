import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  chown,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  open,
  writeFile,
} from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  CapturePlan,
  CheckoutOperationFence,
  DockerBlankSeedWitness,
} from "@hitchlet/contracts/internal";
import type {
  DockerWorkspaceBranch,
  DockerWorkspaceInput,
} from "./docker-checkout.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const safeMountPath = (p: string) =>
  isAbsolute(p) &&
  !/[,:\\\0\r\n]/u.test(p) &&
  !p.split("/").some((part) => part === "." || part === "..");
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
};
const same = (left: unknown, right: unknown) => isDeepStrictEqual(left, right);
const below = (root: string, path: string) => {
  const suffix = relative(root, path);
  return (
    suffix !== "" &&
    suffix !== ".." &&
    !suffix.startsWith(".." + sep) &&
    !isAbsolute(suffix)
  );
};

interface BranchMarker {
  readonly owner: Pick<
    CheckoutOperationFence,
    "ticketId" | "leaseId" | "allocationId" | "generation"
  >;
  readonly input: DockerWorkspaceInput;
}
function branchOwner(fence: CheckoutOperationFence) {
  const { ticketId, leaseId, allocationId, generation } = fence;
  return { ticketId, leaseId, allocationId, generation };
}
interface ReplicaMarker {
  readonly fence: CheckoutOperationFence;
  readonly slotId: string;
  readonly parentVersionId: string;
  readonly replicaId: string;
  readonly stopPointId: string;
  readonly evidenceId: string;
  readonly blankSeed?: DockerBlankSeedWitness;
}

async function privateDirectory(path: string) {
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const entry = await lstat(path);
  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid?.() ||
    (entry.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  )
    throw Error("docker_checkout_directory_not_private");
}
async function directory(path: string) {
  const info = await lstat(path).catch(missing);
  if (info && (!info.isDirectory() || (await realpath(path)) !== path))
    throw Error("docker_checkout_directory_replaced");
  return info;
}
async function marker<T>(path: string): Promise<T | undefined> {
  const info = await lstat(path).catch(missing);
  if (!info) return undefined;
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  )
    throw Error("docker_checkout_marker_invalid");
  return JSON.parse(await readFile(path, "utf8")) as T;
}
async function record(path: string, data: unknown) {
  await writeFile(path, JSON.stringify(data), {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
}
async function syncDirectory(path: string) {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
async function bytes(path: string): Promise<number> {
  let result = 0;
  const seen = new Set<string>();
  async function visit(directory: string) {
    for (const child of await readdir(directory)) {
      const entry = join(directory, child),
        info = await lstat(entry);
      if (info.isDirectory()) await visit(entry);
      else if (info.isFile()) {
        const key = `${info.dev}:${info.ino}`;
        if (!seen.has(key)) {
          seen.add(key);
          result += info.size;
          if (!Number.isSafeInteger(result))
            throw Error("docker_checkout_size_overflow");
        }
      }
    }
  }
  await visit(path);
  return result;
}

/** Native filesystem adapter for Linux overlayfs. Never edits or borrows a previous writable upper. */
export class DockerCheckoutWorkspaces {
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(
    private readonly root: string,
    /** Runtime must establish exact original volume mount absence after its lease write fence. */
    private readonly assertUnmounted: (
      fence: CheckoutOperationFence,
      input: DockerWorkspaceInput,
    ) => Promise<void>,
    private readonly assertVolumeAbsent?: (
      fence: CheckoutOperationFence,
      input: DockerWorkspaceInput,
    ) => Promise<void>,
  ) {}

  private async roots() {
    if (!safeMountPath(this.root) || (await realpath(this.root)) !== this.root)
      throw Error("docker_checkout_storage_root_invalid");
    await privateDirectory(this.root);
    await privateDirectory(join(this.root, "branches"));
    await privateDirectory(join(this.root, "replicas"));
  }
  private branch(fence: CheckoutOperationFence, input: DockerWorkspaceInput) {
    if (
      !uuid.test(fence.allocationId) ||
      !uuid.test(input.slotId) ||
      !uuid.test(input.versionId)
    )
      throw Error("docker_checkout_branch_identity_invalid");
    return join(
      this.root,
      "branches",
      fence.allocationId.toLowerCase() + "-" + input.slotId.toLowerCase(),
    );
  }
  private serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const original = this.pending.get(key) ?? Promise.resolve();
    const next = original.then(run);
    const settled = next.catch(() => undefined);
    this.pending.set(key, settled);
    return next.finally(() => {
      if (this.pending.get(key) === settled) this.pending.delete(key);
    });
  }

  /** Materializes one independent fresh upper/work and retains immutable layers as read-only overlay lowerdirs. */
  prepareWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
  ): Promise<DockerWorkspaceBranch> {
    const base = this.branch(fence, input);
    return this.serial(base, async () => {
      await this.roots();
      if (
        input.lowerDirs.length === 0 ||
        new Set(input.lowerDirs).size !== input.lowerDirs.length
      )
        throw Error("docker_checkout_lower_chain_invalid");
      for (const lower of input.lowerDirs) {
        if (
          !safeMountPath(lower) ||
          below(join(this.root, "branches"), lower) ||
          lower === join(this.root, "branches") ||
          !(await directory(lower))
        )
          throw Error("docker_checkout_lower_chain_unverified");
      }
      await privateDirectory(base);
      const owned: BranchMarker = { owner: branchOwner(fence), input };
      const owner = join(base, "owner.json");
      const recorded = await marker<BranchMarker>(owner);
      if (recorded === undefined) {
        if ((await readdir(base)).length)
          throw Error("docker_checkout_branch_unowned");
        await record(owner, owned);
      } else if (!same(recorded, owned))
        throw Error("docker_checkout_branch_owner_changed");
      // A stopped generation moved to Storage is not a reusable writable branch.
      if (await marker<ReplicaMarker>(join(base, "capture.json")))
        throw Error("docker_checkout_branch_already_captured");
      const upper = join(base, "upper"),
        work = join(base, "work");
      const created = await mkdir(upper, { mode: 0o755 })
        .then(() => true)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
          return false;
        });
      if (created && process.getuid?.() === 0) await chown(upper, 1000, 1000);
      await mkdir(work, { mode: 0o700 }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        },
      );
      const upperInfo = await directory(upper),
        workInfo = await directory(work);
      if (!upperInfo || !workInfo || upperInfo.dev !== workInfo.dev)
        throw Error("docker_checkout_overlay_backing_changed");
      return {
        slotId: input.slotId,
        versionId: input.versionId,
        volumeName: input.volumeName,
        target: input.target,
        options: {
          type: "overlay",
          device: "overlay",
          o: `lowerdir=${input.lowerDirs.join(":")},upperdir=${upper},workdir=${work}`,
        },
      };
    });
  }

  /** Read exact branch identity and mount options without creating or reopening anything. */
  async inspectWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
  ): Promise<DockerWorkspaceBranch | undefined> {
    const base = this.branch(fence, input);
    if (!(await directory(base))) return undefined;
    const owned = await marker<BranchMarker>(join(base, "owner.json"));
    if (!same(owned, { owner: branchOwner(fence), input }))
      throw Error("docker_checkout_branch_owner_changed");
    const upper = join(base, "upper"),
      work = join(base, "work");
    const captured = await marker<ReplicaMarker>(join(base, "capture.json"));
    if (!(await directory(work)) || (!captured && !(await directory(upper))))
      throw Error("docker_checkout_branch_presence_unknown");
    return {
      slotId: input.slotId,
      versionId: input.versionId,
      volumeName: input.volumeName,
      target: input.target,
      options: {
        type: "overlay",
        device: "overlay",
        o: `lowerdir=${input.lowerDirs.join(":")},upperdir=${upper},workdir=${work}`,
      },
    };
  }

  /** Transfers the native upper by atomic rename, preserving whiteouts, xattrs and hard links. */
  protectWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
    target: CapturePlan["targets"][number],
    stopPointId: string,
  ): Promise<{
    logicalBytes: number;
    evidenceId: string;
    blankSeed?: DockerBlankSeedWitness;
  }> {
    const base = this.branch(fence, input);
    return this.serial(base, async () => {
      if (
        target.slot.kind !== "workspace" ||
        target.slot.slotId !== input.slotId ||
        target.parentVersionId !== input.versionId ||
        !uuid.test(target.replicaId) ||
        !uuid.test(stopPointId)
      )
        throw Error("docker_checkout_replica_target_mismatch");
      await this.roots();
      if (!(await directory(base)))
        throw Error("docker_checkout_branch_absent");
      await privateDirectory(base);
      const original = await marker<BranchMarker>(join(base, "owner.json"));
      if (!same(original, { owner: branchOwner(fence), input }))
        throw Error("docker_checkout_branch_owner_changed");
      await this.assertUnmounted(fence, input);
      const blankSeed = input.blankSeed;
      if (blankSeed) {
        const blank = join(this.root, "blank"),
          stat = await directory(blank);
        if (
          blankSeed.slotId !== input.slotId ||
          blankSeed.versionId !== input.versionId ||
          blankSeed.replicaId !== input.versionId ||
          blankSeed.relativeDir !== basename(this.root) + "/blank" ||
          input.lowerDirs.length !== 1 ||
          input.lowerDirs[0] !== blank ||
          !stat ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o222) !== 0 ||
          (await readdir(blank)).length !== 0
        )
          throw Error("docker_checkout_blank_seed_unverified");
      }
      const expected = {
        fence,
        slotId: input.slotId,
        parentVersionId: input.versionId,
        replicaId: target.replicaId,
        stopPointId,
        ...(blankSeed && { blankSeed }),
      };
      const intent = join(base, "capture.json");
      let saved = await marker<ReplicaMarker>(intent);
      if (!saved) {
        saved = { ...expected, evidenceId: randomUUID() };
        await record(intent, saved);
        await syncDirectory(base);
      }
      const { evidenceId, ...binding } = saved;
      if (!same(binding, expected) || !uuid.test(evidenceId))
        throw Error("docker_checkout_capture_replay_conflict");
      const replica = join(
        this.root,
        "replicas",
        target.replicaId.toLowerCase(),
      );
      await privateDirectory(replica);
      const receipt = join(replica, "owner.json");
      const prior = await marker<ReplicaMarker>(receipt);
      if (prior === undefined) {
        if ((await readdir(replica)).length)
          throw Error("docker_checkout_replica_unowned");
        await record(receipt, saved);
        await syncDirectory(replica);
      } else if (!same(prior, saved))
        throw Error("docker_checkout_replica_owner_changed");
      const source = join(base, "upper"),
        destination = join(replica, "upper");
      const before = await directory(source),
        after = await directory(destination);
      if ((before && after) || (!before && !after))
        throw Error("docker_checkout_replica_presence_unknown");
      if (before) {
        await this.assertUnmounted(fence, input);
        await rename(source, destination);
        await syncDirectory(base);
        await syncDirectory(replica);
      }
      if ((await directory(source)) || !(await directory(destination)))
        throw Error("docker_checkout_replica_transfer_unknown");
      return {
        logicalBytes: await bytes(destination),
        evidenceId,
        ...(blankSeed && { blankSeed }),
      };
    });
  }

  /** Read the protected local replica without reopening the old writable branch. */
  async inspectReplica(replicaId: string) {
    if (!uuid.test(replicaId))
      throw Error("docker_checkout_replica_id_invalid");
    await this.roots();
    const replica = join(this.root, "replicas", replicaId.toLowerCase());
    if (!(await directory(replica))) return undefined;
    await privateDirectory(replica);
    const receipt = await marker<ReplicaMarker>(join(replica, "owner.json"));
    const path = join(replica, "upper");
    if (!receipt || receipt.replicaId !== replicaId || !(await directory(path)))
      return undefined;
    return { receipt, path, logicalBytes: await bytes(path) };
  }

  /** Stage-only native marker: never a captured stop point or reclaim authority. */
  async inspectStagedReplica(
    replicaId: string,
    runtimeIdentityId: string,
    backingPath: string,
  ) {
    if (!uuid.test(replicaId))
      throw Error("docker_checkout_replica_id_invalid");
    await this.roots();
    const replica = join(this.root, "replicas", replicaId.toLowerCase());
    if (!(await directory(replica))) return undefined;
    await privateDirectory(replica);
    const stage = await marker<{
      request: {
        replicaId: string;
        runtimeIdentityId: string;
        backingPathDigest: string;
        kind: string;
        format: string;
        slotId: string;
        versionId: string;
        ownerId: string;
        operationId: string;
        sourceReplicaId: string;
        parentVersionIds: string[];
      };
      receipt: {
        status: string;
        locationRef: string;
        nativeIdentity: string;
        evidenceId: string;
        chargedBytes: number;
      };
    }>(join(replica, "staged.json"));
    if (!stage) return undefined;
    const path = join(replica, "upper"),
      observed = await directory(path);
    if (!observed) return undefined;
    const stat = await lstat(path, { bigint: true });
    const hash = (s: string) =>
      "sha256:" + createHash("sha256").update(s).digest("hex");
    if (
      stage.request.replicaId !== replicaId ||
      stage.request.runtimeIdentityId !== runtimeIdentityId ||
      stage.request.backingPathDigest !== hash(backingPath) ||
      stage.request.kind !== "workspace" ||
      stage.request.format !== "docker-overlay-pax" ||
      !uuid.test(stage.request.versionId) ||
      !uuid.test(stage.request.operationId) ||
      !uuid.test(stage.request.sourceReplicaId) ||
      !stage.request.ownerId ||
      !stage.request.slotId ||
      stage.request.parentVersionIds.length !== 1 ||
      stage.receipt.status !== "staged" ||
      stage.receipt.locationRef !== "docker-overlay:" + path ||
      !uuid.test(stage.receipt.evidenceId) ||
      stage.receipt.nativeIdentity !==
        hash("overlay:" + stat.dev.toString() + ":" + stat.ino.toString()) ||
      !Number.isSafeInteger(stage.receipt.chargedBytes) ||
      stage.receipt.chargedBytes < 0
    )
      throw Error("docker_checkout_staged_replica_changed");
    if (await marker<ReplicaMarker>(join(replica, "owner.json")))
      throw Error("docker_checkout_stage_capture_conflict");
    return { path, receipt: stage.receipt, request: stage.request };
  }

  /** Storage has fenced all live references before supplying this exact replica receipt. */
  reclaimWorkspace(
    fence: CheckoutOperationFence,
    target: CapturePlan["targets"][number],
    stopPointId: string,
    evidenceId: string,
    assertUnmounted: (path: string) => Promise<void>,
  ): Promise<void> {
    if (
      target.slot.kind !== "workspace" ||
      !uuid.test(target.replicaId) ||
      !uuid.test(stopPointId) ||
      !uuid.test(evidenceId)
    )
      throw Error("docker_checkout_reclaim_invalid");
    const slotId = target.slot.slotId;
    const replica = join(this.root, "replicas", target.replicaId.toLowerCase());
    return this.serial(replica, async () => {
      await this.roots();
      const retiringRoot = join(this.root, "reclaims");
      await privateDirectory(retiringRoot);
      const retiring = join(retiringRoot, target.replicaId.toLowerCase());
      const intent = join(
        retiringRoot,
        target.replicaId.toLowerCase() + ".json",
      );
      const expected = {
        fence,
        slotId,
        parentVersionId: target.parentVersionId,
        replicaId: target.replicaId,
        stopPointId,
        evidenceId,
      };
      const prior = await marker<ReplicaMarker>(intent);
      if (prior && !same(prior, expected))
        throw Error("docker_checkout_reclaim_receipt_changed");
      const existing = await this.inspectReplica(target.replicaId);
      if (existing) {
        const { blankSeed: _, ...originalReceipt } = existing.receipt;
        if (!same(originalReceipt, expected) || (await directory(retiring)))
          throw Error("docker_checkout_reclaim_receipt_changed");
        for (const entry of await readdir(join(this.root, "branches"))) {
          const branch = join(this.root, "branches", entry);
          if (!(await directory(branch)))
            throw Error("docker_checkout_reclaim_branch_unknown");
          const owner = await marker<BranchMarker>(join(branch, "owner.json"));
          if (!owner || owner.input.lowerDirs.includes(existing.path))
            throw Error("docker_checkout_reclaim_live_branch");
        }
        await assertUnmounted(replica);
        if (!prior) {
          await record(intent, expected);
          await syncDirectory(retiringRoot);
        }
        await rename(replica, retiring);
        await syncDirectory(join(this.root, "replicas"));
        await syncDirectory(retiringRoot);
      } else if (await directory(replica))
        throw Error("docker_checkout_reclaim_presence_unknown");
      if (await directory(retiring)) {
        if (!prior && !existing)
          throw Error("docker_checkout_reclaim_presence_unknown");
        await assertUnmounted(retiring);
        await rm(retiring, { recursive: true, force: false });
        await syncDirectory(retiringRoot);
      }
      if ((await directory(replica)) || (await directory(retiring)))
        throw Error("docker_checkout_reclaim_unconfirmed");
      if (await marker<ReplicaMarker>(intent)) {
        await rm(intent);
        await syncDirectory(retiringRoot);
      }
    });
  }

  /** Release only the original wrapper after native volume absence. Captured uppers stay with their new Storage owner. */
  settleWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
    transfer?: { replicaId: string; stopPointId: string; evidenceId: string },
  ): Promise<void> {
    const base = this.branch(fence, input);
    return this.serial(base, async () => {
      if (!this.assertVolumeAbsent)
        throw Error("docker_checkout_volume_absence_unavailable");
      await this.roots();
      await this.assertVolumeAbsent(fence, input);
      await this.assertUnmounted(fence, input);
      if (!(await directory(base))) {
        if (transfer) {
          const replica = await this.inspectReplica(transfer.replicaId);
          if (
            !replica ||
            !same(replica.receipt.fence, fence) ||
            replica.receipt.slotId !== input.slotId ||
            replica.receipt.parentVersionId !== input.versionId ||
            replica.receipt.stopPointId !== transfer.stopPointId ||
            replica.receipt.evidenceId !== transfer.evidenceId
          )
            throw Error("docker_checkout_transfer_unconfirmed");
        }
        return;
      }
      await privateDirectory(base);
      if (
        !same(await marker<BranchMarker>(join(base, "owner.json")), {
          owner: branchOwner(fence),
          input,
        })
      )
        throw Error("docker_checkout_branch_owner_changed");
      const captured = await marker<ReplicaMarker>(join(base, "capture.json"));
      if (captured) {
        if (
          !transfer ||
          captured.replicaId !== transfer.replicaId ||
          captured.stopPointId !== transfer.stopPointId ||
          captured.evidenceId !== transfer.evidenceId ||
          !same(captured.fence, fence)
        )
          throw Error("docker_checkout_transfer_unconfirmed");
        const replica = await this.inspectReplica(transfer.replicaId);
        if (
          !replica ||
          !same(replica.receipt, captured) ||
          (await directory(join(base, "upper")))
        )
          throw Error("docker_checkout_transfer_unconfirmed");
      } else if (transfer) throw Error("docker_checkout_transfer_unconfirmed");
      await rm(base, { recursive: true, force: false });
      await syncDirectory(join(this.root, "branches"));
    });
  }
}
