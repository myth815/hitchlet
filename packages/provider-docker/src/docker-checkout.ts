import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  CapturePlanSchema,
  CheckoutOperationFenceSchema,
  StoppedCheckoutProofSchema,
  matchesCapturePlan,
  type CapturePlan,
  type CheckoutOperationFence,
  type StoppedCheckoutProof,
  type DockerBlankSeedWitness,
} from "@hitchlet/contracts/internal";
import type { ProvisionIdentity } from "@hitchlet/execution-contract";
import type { DockerEngineTransport } from "./docker-transport.js";
import { containerOwnership, tarFile } from "./docker-provider.js";

/** An already verified immutable local workspace version, ordered newest layer first. */
export type DockerWorkspaceInput = Readonly<{
  slotId: string;
  versionId: string;
  volumeName: string;
  target: string;
  lowerDirs: readonly string[];
  blankSeed?: DockerBlankSeedWitness | undefined;
}>;
export type DockerWorkspaceBranch = Readonly<{
  slotId: string;
  versionId: string;
  volumeName: string;
  target: string;
  options: Readonly<{ type: "overlay"; device: "overlay"; o: string }>;
}>;
export type DockerDiskBinding = Readonly<{
  systemVersionId: string;
  /** Exact immutable local Engine image selected by Storage, not a tag. */
  imageId: string;
  workspaces: readonly DockerWorkspaceInput[];
}>;
export type DockerCheckoutAllocation = Readonly<{
  fence: CheckoutOperationFence;
  identity: ProvisionIdentity;
  contractHash: string;
  engineId: string;
  /** The original allocation's actual workload, not a gateway or unrelated member. */
  workloadId: string;
  nativeIds: readonly string[];
  accessProtocol: "ssh" | "vnc" | "none";
  disks: DockerDiskBinding;
  /** Exact native options recorded when each distinct workspace was prepared. */
  branches: readonly DockerWorkspaceBranch[];
}>;

/** Node-side authority owns branch directories and transfers protected replicas to Storage. */
export interface DockerCheckoutStoragePort {
  inspectWorkspace?(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
  ): Promise<DockerWorkspaceBranch | undefined>;
  prepareWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
  ): Promise<DockerWorkspaceBranch>;
  /** Move the exact stopped upper into the preallocated protected replica; replay returns the same receipt. */
  protectWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
    target: CapturePlan["targets"][number],
    stopPointId: string,
  ): Promise<{ logicalBytes: number; evidenceId: string }>;
  /** Verify the exact Engine image exists and is pinned to this replica before returning custody evidence. */
  protectSystem(
    fence: CheckoutOperationFence,
    target: CapturePlan["targets"][number],
    stopPointId: string,
    imageId: string,
    logicalBytes: number,
  ): Promise<{ evidenceId: string }>;
}

/** The existing lease/Network authority supplies the durable stop point after access revocation. */
export interface DockerCheckoutControlPort {
  resolveCapture(
    fence: CheckoutOperationFence,
  ): Promise<DockerCheckoutAllocation>;
  stopAndFence(allocation: DockerCheckoutAllocation): Promise<string>;
  assertFenced(
    allocation: DockerCheckoutAllocation,
    stopPointId: string,
  ): Promise<void>;
  /** Existing provider journal owns the native named-volume creation and unknown-outcome reconciliation. */
  ensureVolume(
    fence: CheckoutOperationFence,
    request: {
      Name: string;
      Driver: "local";
      Labels: Record<string, string>;
      DriverOpts: DockerWorkspaceBranch["options"];
    },
  ): Promise<void>;
  assertNewBranch(
    fence: CheckoutOperationFence,
    disks: DockerDiskBinding,
  ): Promise<void>;
}

const fullId = /^[a-f0-9]{64}$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const volumeName = /^hitchlet-[a-z0-9-]+$/u;
const label = "io.hitchlet.checkout-capture";
const slotKey = (slot: CapturePlan["targets"][number]["slot"]) =>
  slot.kind === "system" ? "system" : slot.slotId.toLowerCase();
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const array = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const labels = (data: Record<string, unknown>) =>
  object(object(data.Config).Labels);
const matches = (
  actual: Record<string, unknown>,
  expected: Record<string, string>,
) => Object.entries(expected).every(([k, v]) => actual[k] === v);
const same = (left: unknown, right: unknown) => isDeepStrictEqual(left, right);

function checkedDisks(disks: DockerDiskBinding): void {
  if (!uuid.test(disks.systemVersionId) || !imageId.test(disks.imageId))
    throw new Error("docker_checkout_system_identity_invalid");
  const slots = new Set<string>(),
    names = new Set<string>(),
    targets = new Set<string>();
  for (const input of disks.workspaces) {
    const slot = input.slotId.toLowerCase();
    if (
      !uuid.test(slot) ||
      !uuid.test(input.versionId) ||
      !volumeName.test(input.volumeName) ||
      !input.target.startsWith("/") ||
      input.target === "/" ||
      input.target.endsWith("/") ||
      input.target
        .split("/")
        .slice(1)
        .some((part) => !part || part === "." || part === "..") ||
      /[\0\r\n]/u.test(input.target) ||
      slots.has(slot) ||
      names.has(input.volumeName) ||
      targets.has(input.target) ||
      [...targets].some(
        (target) =>
          target.startsWith(input.target + "/") ||
          input.target.startsWith(target + "/"),
      )
    )
      throw new Error("docker_checkout_workspace_identity_invalid");
    slots.add(slot);
    names.add(input.volumeName);
    targets.add(input.target);
  }
}

/** Native Docker checkout adapter. Network provisioning remains with DockerEngineProvider. */
export class DockerCheckoutRuntime {
  constructor(
    private readonly transport: DockerEngineTransport,
    private readonly engineId: string,
    private readonly storage: DockerCheckoutStoragePort,
    private readonly control: DockerCheckoutControlPort,
  ) {}

  /** Cold branch opens only the selected immutable system and zero or more fresh writable volumes. */
  async prepareCold(
    fence: CheckoutOperationFence,
    disks: DockerDiskBinding,
    identity: ProvisionIdentity,
    contractHash: string,
    ensureVolume: DockerCheckoutControlPort["ensureVolume"] = this.control.ensureVolume.bind(
      this.control,
    ),
    onVolume?: (branch: DockerWorkspaceBranch) => Promise<void>,
  ) {
    CheckoutOperationFenceSchema.parse(fence);
    checkedDisks(disks);
    if (
      identity.allocationId !== fence.allocationId ||
      identity.generation !== fence.generation ||
      identity.controlVersion !== fence.controlVersion
    )
      throw Error("docker_checkout_branch_fence_mismatch");
    await this.verifyEngine();
    await this.control.assertNewBranch(fence, disks);
    await this.inspectImage(disks.imageId);
    const mounts = [];
    const branches: DockerWorkspaceBranch[] = [];
    for (const input of disks.workspaces) {
      const branch = await this.storage.prepareWorkspace(fence, input);
      if (
        branch.slotId !== input.slotId ||
        branch.versionId !== input.versionId ||
        branch.volumeName !== input.volumeName ||
        branch.target !== input.target ||
        branch.options.type !== "overlay" ||
        branch.options.device !== "overlay" ||
        !branch.options.o.startsWith("lowerdir=")
      )
        throw Error("docker_checkout_branch_mismatch");
      const expected = {
        ...containerOwnership(identity, contractHash),
        "io.hitchlet.workspace-slot": input.slotId,
        "io.hitchlet.workspace-parent": input.versionId,
      };
      let native = await this.optional(
        "volumes/" + encodeURIComponent(input.volumeName),
      );
      if (!native) {
        await this.control.assertNewBranch(fence, disks);
        await ensureVolume(fence, {
          Name: input.volumeName,
          Driver: "local",
          Labels: expected,
          DriverOpts: branch.options,
        });
        native = await this.optional(
          "volumes/" + encodeURIComponent(input.volumeName),
        );
      }
      if (
        !native ||
        native.Name !== input.volumeName ||
        native.Driver !== "local" ||
        !matches(object(native.Labels), expected) ||
        !same(native.Options, branch.options)
      )
        throw Error("docker_checkout_volume_owner_mismatch");
      await onVolume?.(branch);
      branches.push(branch);
      mounts.push({
        Type: "volume" as const,
        Source: input.volumeName,
        Target: input.target,
        ReadOnly: false as const,
        VolumeOptions: { NoCopy: true as const },
      });
    }
    return { imageId: disks.imageId, mounts, branches };
  }

  inspectWorkspace(
    fence: CheckoutOperationFence,
    input: DockerWorkspaceInput,
  ): Promise<DockerWorkspaceBranch | undefined> {
    if (!this.storage.inspectWorkspace)
      throw Error("docker_checkout_workspace_inspection_unavailable");
    return this.storage.inspectWorkspace(fence, input);
  }

  /** Capture all selected slots at one frozen stopped allocation; Docker has no qualified RAM resume here. */
  async captureStoppedCheckout(
    input: CapturePlan,
  ): Promise<StoppedCheckoutProof> {
    const plan = CapturePlanSchema.parse(input);
    const allocation = await this.control.resolveCapture(plan.fence);
    checkedDisks(allocation.disks);
    if (
      !same(allocation.fence, plan.fence) ||
      allocation.engineId !== this.engineId ||
      allocation.identity.allocationId !== plan.fence.allocationId ||
      allocation.identity.generation !== plan.fence.generation ||
      allocation.identity.controlVersion !== plan.fence.controlVersion ||
      !allocation.nativeIds.includes(allocation.workloadId) ||
      new Set(allocation.nativeIds).size !== allocation.nativeIds.length ||
      !allocation.nativeIds.every((id) => fullId.test(id))
    )
      throw Error("docker_checkout_capture_identity_mismatch");
    if (
      allocation.branches.length !== allocation.disks.workspaces.length ||
      new Set(allocation.branches.map((b) => b.slotId.toLowerCase())).size !==
        allocation.branches.length ||
      allocation.disks.workspaces.some((w) => {
        const b = allocation.branches.find((b) => b.slotId === w.slotId);
        return (
          !b ||
          b.versionId !== w.versionId ||
          b.volumeName !== w.volumeName ||
          b.target !== w.target
        );
      })
    )
      throw Error("docker_checkout_branch_receipt_mismatch");
    const parents = new Map<string, string>([
      ["system", allocation.disks.systemVersionId],
      ...allocation.disks.workspaces.map(
        (w) => [w.slotId.toLowerCase(), w.versionId] as [string, string],
      ),
    ]);
    if (
      plan.targets.some(
        (t) => parents.get(slotKey(t.slot)) !== t.parentVersionId,
      ) ||
      (plan.checkoutId && plan.targets.length !== parents.size)
    )
      throw Error("docker_checkout_capture_targets_mismatch");
    await this.verifyEngine();
    const stopPointId = await this.control.stopAndFence(allocation);
    if (!uuid.test(stopPointId))
      throw Error("docker_checkout_stop_point_invalid");
    const receipts = [];
    for (const target of plan.targets) {
      await this.control.assertFenced(allocation, stopPointId);
      const workload = await this.assertStopped(allocation);
      const workspace = allocation.disks.workspaces.find(
        (w) => w.slotId.toLowerCase() === slotKey(target.slot),
      );
      const receipt =
        target.slot.kind === "system"
          ? await this.captureSystem(allocation, target, stopPointId, workload)
          : await this.storage.protectWorkspace(
              plan.fence,
              workspace!,
              target,
              stopPointId,
            );
      receipts.push({ ...target, ...receipt, stopPointId });
    }
    await this.control.assertFenced(allocation, stopPointId);
    await this.assertStopped(allocation);
    const proof = StoppedCheckoutProofSchema.parse({
      fence: plan.fence,
      stopPointId,
      disks: receipts,
    });
    if (!matchesCapturePlan(plan, proof))
      throw Error("docker_checkout_capture_proof_mismatch");
    return proof;
  }

  private async assertStopped(allocation: DockerCheckoutAllocation) {
    await this.verifyEngine();
    const expected = containerOwnership(
      allocation.identity,
      allocation.contractHash,
    );
    let workload: Record<string, unknown> | undefined;
    for (const id of allocation.nativeIds) {
      const box = await this.json("GET", "containers/" + id + "/json");
      const state = object(box.State);
      if (
        box.Id !== id ||
        !matches(labels(box), expected) ||
        state.Running !== false ||
        state.Pid !== 0 ||
        state.Restarting !== false
      )
        throw Error("docker_checkout_stop_unconfirmed");
      if (id === allocation.workloadId) workload = box;
    }
    if (!workload || workload.Image !== allocation.disks.imageId)
      throw Error("docker_checkout_system_changed");
    for (const workspace of allocation.disks.workspaces) {
      const branch = allocation.branches.find(
        (b) => b.slotId === workspace.slotId,
      );
      const mount = array(workload.Mounts)
        .map(object)
        .find((m) => m.Destination === workspace.target);
      const native = await this.optional(
        "volumes/" + encodeURIComponent(workspace.volumeName),
      );
      if (
        !mount ||
        mount.Type !== "volume" ||
        mount.Name !== workspace.volumeName ||
        mount.RW !== true ||
        !native ||
        native.Name !== workspace.volumeName ||
        native.Driver !== "local" ||
        !branch ||
        !same(native.Options, branch.options) ||
        !matches(object(native.Labels), {
          ...expected,
          "io.hitchlet.workspace-slot": workspace.slotId,
          "io.hitchlet.workspace-parent": workspace.versionId,
        })
      )
        throw Error("docker_checkout_workspace_changed");
    }
    return workload;
  }

  private async captureSystem(
    allocation: DockerCheckoutAllocation,
    target: CapturePlan["targets"][number],
    stopPointId: string,
    workload: Record<string, unknown>,
  ) {
    const parent = await this.inspectImage(allocation.disks.imageId);
    const f = allocation.fence;
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          f.operationId,
          f.ticketId,
          f.leaseId,
          f.allocationId,
          f.generation,
          f.controlVersion,
          slotKey(target.slot),
          target.parentVersionId,
          target.replicaId,
          stopPointId,
          allocation.workloadId,
          allocation.disks.imageId,
        ]),
      )
      .digest("hex");
    const repo = "hitchlet-checkout-" + target.replicaId.toLowerCase();
    const ref = repo + ":captured";
    let record = await this.optional(
      "images/" + encodeURIComponent(ref) + "/json",
    );
    if (!record) {
      await this.control.assertFenced(allocation, stopPointId);
      if (workload.Image !== parent.Id)
        throw Error("docker_checkout_parent_changed");
      // Original lease access is already fenced. Remove only the well-known
      // managed identity material from the stopped writable upper before commit.
      const secrets: { path: string; name: string }[] =
        allocation.accessProtocol === "ssh"
          ? ["ed25519", "ecdsa", "rsa"].flatMap((kind) => [
              { path: "/etc/ssh", name: `ssh_host_${kind}_key` },
              { path: "/etc/ssh", name: `ssh_host_${kind}_key.pub` },
            ])
          : allocation.accessProtocol === "vnc"
            ? [
                { path: "/run/hitchlet", name: "vnc.auth" },
                { path: "/run/hitchlet", name: "vnc-password" },
              ]
            : [];
      for (const secret of secrets) {
        await this.control.assertFenced(allocation, stopPointId);
        const cleaned = await this.transport.send({
          method: "PUT",
          path: `containers/${allocation.workloadId}/archive?path=${encodeURIComponent(secret.path)}`,
          headers: { "content-type": "application/x-tar" },
          body: tarFile(secret.name, Buffer.alloc(0)),
          timeoutMs: 10000,
        });
        if (!cleaned.ok)
          throw Error("docker_checkout_managed_identity_clear_failed");
        await cleaned.body?.cancel();
        const observed = await this.transport.send({
          method: "HEAD",
          path: `containers/${allocation.workloadId}/archive?path=${encodeURIComponent(secret.path + "/" + secret.name)}`,
          timeoutMs: 10000,
        });
        const stat = observed.headers.get("x-docker-container-path-stat");
        if (
          !observed.ok ||
          !stat ||
          object(JSON.parse(Buffer.from(stat, "base64").toString("utf8")))
            .size !== 0
        )
          throw Error("docker_checkout_managed_identity_clear_unconfirmed");
      }
      const query = new URLSearchParams({
        container: allocation.workloadId,
        repo,
        tag: "captured",
        pause: "false",
      });
      query.append("changes", `LABEL ${label}=${fingerprint}`);
      // Preserve the original image configuration rather than the allocation's injected command/labels.
      const committed = await this.json(
        "POST",
        "commit?" + query.toString(),
        object(parent.Config),
      );
      record = await this.optional(
        "images/" + encodeURIComponent(ref) + "/json",
      );
      if (!record || committed.Id !== record.Id)
        throw Error("docker_checkout_commit_readback_mismatch");
    }
    const before = array(object(parent.RootFS).Layers),
      after = array(object(record?.RootFS).Layers);
    if (
      !record ||
      typeof record.Id !== "string" ||
      !imageId.test(record.Id) ||
      labels(record)[label] !== fingerprint ||
      before.length === 0 ||
      after.length < before.length ||
      !same(after.slice(0, before.length), before) ||
      typeof record.Size !== "number" ||
      !Number.isSafeInteger(record.Size) ||
      record.Size < 0
    )
      throw Error("docker_checkout_image_capture_unconfirmed");
    const protection = await this.storage.protectSystem(
      allocation.fence,
      target,
      stopPointId,
      record.Id,
      record.Size,
    );
    return { logicalBytes: record.Size, evidenceId: protection.evidenceId };
  }
  private async verifyEngine() {
    if ((await this.json("GET", "info")).ID !== this.engineId)
      throw Error("docker_checkout_engine_changed");
  }
  private async inspectImage(id: string) {
    const data = await this.json(
      "GET",
      "images/" + encodeURIComponent(id) + "/json",
    );
    if (data.Id !== id) throw Error("docker_checkout_image_changed");
    return data;
  }
  private async optional(path: string) {
    const response = await this.transport.send({
      method: "GET",
      path,
      timeoutMs: 10000,
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw Error("docker_checkout_native_read_failed");
    return object(await response.json());
  }
  private async json(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) {
    const response = await this.transport.send({
      method,
      path,
      timeoutMs: 120000,
      ...(body
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    if (!response.ok) throw Error("docker_checkout_native_request_failed");
    return object(await response.json());
  }
}
