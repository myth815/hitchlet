import { createHash } from "node:crypto";
import {
  OciDigestSchema,
  StorageDiskSlotSchema,
  type Id,
} from "@hitchlet/contracts";
import type {
  RegistryClosureProof,
  RegistryObjectRef,
} from "@hitchlet/contracts/internal";
import { z } from "zod";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import { archiveManifestMediaType } from "./registry-manifest-upload.js";
import {
  archiveObjectKey,
  type ArchivePlan,
  type BindUpload,
  type RetainedArchiveParent,
} from "./registry-upload-tasks.js";

const opaque = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u);
const sourceKind = z.enum(["artifact", "delta", "snapshot"]);
const replica = z
  .object({
    ownerId: opaque,
    versionId: opaque,
    replicaId: opaque,
    stopPointId: opaque,
    evidenceId: opaque,
    source: sourceKind,
  })
  .strict();
const fenceNumber = z.number().int().safe().positive();
const saveFence = z
  .object({
    operationId: opaque,
    ticketId: opaque,
    leaseId: opaque,
    allocationId: opaque,
    generation: fenceNumber,
    controlVersion: fenceNumber,
  })
  .strict();
const storageReleaseAuthority = z
  .object({
    backendKind: z.literal("docker"),
    nodeId: opaque,
    nativeRuntimeNamespaceId: opaque,
    identity: z
      .object({
        installationId: opaque,
        runtimeIdentityId: opaque,
        connectionRevisionId: opaque,
        allocationId: opaque,
        generation: fenceNumber,
        operationId: opaque,
        controlVersion: fenceNumber,
        purpose: z.literal("tenant"),
      })
      .strict(),
    saveFence,
  })
  .strict();
const vmReleaseAuthority = storageReleaseAuthority.extend({
  backendKind: z.enum(["hyperv", "tart"]),
});
const vmDiskSelection = z
  .object({
    backendKind: z.enum(["hyperv", "tart"]),
    locationRef: z.string().min(1).max(4096),
    releaseAuthority: vmReleaseAuthority,
    slot: StorageDiskSlotSchema,
    parentVersionIds: z.array(opaque).max(256),
  })
  .strict()
  .refine(
    (v) =>
      v.backendKind === v.releaseAuthority.backendKind &&
      new Set(v.parentVersionIds).size === v.parentVersionIds.length,
  );
const objectRef = z
  .object({
    source: sourceKind,
    digest: OciDigestSchema,
    sizeBytes: z.number().int().safe().nonnegative(),
  })
  .strict();
const dockerWorkspaceCapture = z.object({
  engineId: opaque,
  slotId: opaque,
  locationDigest: OciDigestSchema,
  releaseAuthority: storageReleaseAuthority,
});
const nativeRequest = z
  .object({
    operationId: opaque,
    sourceRef: opaque,
    replica,
    dockerImage: z
      .object({
        engineId: opaque,
        imageId: OciDigestSchema,
        imageBytes: z.number().int().safe().nonnegative(),
        releaseAuthority: storageReleaseAuthority,
        parentVersionIds: z.array(opaque),
      })
      .strict()
      .optional(),
    dockerWorkspace: dockerWorkspaceCapture
      .extend({
        parentVersionId: opaque,
        parentRoot: objectRef,
      })
      .strict()
      .optional(),
    vmDisk: vmDiskSelection.optional(),
    dockerBlankWorkspace: dockerWorkspaceCapture
      .extend({ child: replica })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    ({ dockerImage, dockerWorkspace, dockerBlankWorkspace, vmDisk }) =>
      [dockerImage, dockerWorkspace, dockerBlankWorkspace, vmDisk].filter(
        Boolean,
      ).length <= 1,
  );
const description = z
  .object({
    manifest: objectRef,
    objects: z.array(objectRef).min(1),
    manifests: z
      .array(
        z
          .object({ object: objectRef, mediaType: archiveManifestMediaType })
          .strict(),
      )
      .min(1),
    retainedParent: objectRef.optional(),
  })
  .strict();
const receipt = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("described"),
      request: nativeRequest,
      description,
    })
    .strict(),
  z.object({ status: z.literal("uploaded"), request: nativeRequest }).strict(),
  z.object({ status: z.literal("rejected") }).strict(),
  z.object({ status: z.literal("unconfirmed") }).strict(),
  z.object({ status: z.literal("pending") }).strict(),
  z.object({ status: z.literal("unsupported") }).strict(),
]);

export type NativeArchiveSelection = z.input<typeof nativeRequest>;
type NativeArchivePlan = ArchivePlan & { readonly manifest: RegistryObjectRef };

type OriginalSaveReadback = Readonly<{
  ownerId: Id;
  id: Id;
  plan: { fence: z.input<typeof saveFence> };
  receipt: {
    operationId: Id;
    stopPointId: Id;
    system: { versionId: Id } | null;
    workspaces?: readonly { slotId: Id; versionId: Id }[];
  };
  returnConfirmation?: {
    saveOperationId: Id;
    stopPointId: Id;
    releasedAtMs: number;
  };
}>;

type DockerArchiveReadback = Readonly<{
  ownerId: Id;
  replicaRow: { id: Id; version_id: Id; location_ref: string };
  version: {
    versionId: Id;
    kind: "system" | "workspace";
    logicalBytes: number;
    slotId?: Id;
    parentVersionIds: readonly Id[];
  };
  replica: {
    replicaId: Id;
    evidenceId: Id;
    locationRef: string;
    runtimeIdentityId?: Id;
    nodeId?: Id;
    releaseAuthority?: unknown;
  };
  save: OriginalSaveReadback;
}>;

/** The current authenticated enrollment's read binding for the captured Runtime revision. */
type DockerArchiveBinding = Readonly<{
  engineId: string;
  nodeId: Id;
  nativeRuntimeNamespaceId: Id;
  installationId: Id;
  runtimeIdentityId: Id;
  connectionRevisionId: Id;
}>;

type ArchiveSelection = { operationId: Id; sourceRef: Id; ownerId: Id };

export type VerifiedDockerWorkspaceParent = Readonly<{
  targetRef: Id;
  versionId: Id;
  ownerId: Id;
  slotId?: Id;
  closure: RegistryClosureProof;
  blankSeedReplicaId?: Id;
}>;

/** The owner-scoped initial Workspace version and source row from Storage. */
export type RegisteredBlankWorkspaceSeed = Readonly<{
  ownerId: Id;
  version: {
    kind: "workspace";
    versionId: Id;
    slotId: Id;
    logicalBytes: number;
    parentVersionIds: readonly Id[];
  };
  replicaRow: { id: Id; version_id: Id; location_ref: string };
}>;

/** Builds the device command from persisted Storage and current enrollment readback. */
export function dockerImageArchiveSelection(
  archive: ArchiveSelection,
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
): NativeArchiveSelection {
  const { version, replica: local, save } = readback;
  if (
    version.kind !== "system" ||
    !local.locationRef.startsWith("docker-image:")
  )
    throw new DeviceNativeArchiveUnavailable("unsupported");
  const releaseAuthority = confirmedDockerCapture(archive, readback, binding);
  if (save.receipt.system?.versionId !== version.versionId)
    throw new Error("Native archive authority differs from the confirmed save");
  return nativeRequest.parse({
    operationId: archive.operationId,
    sourceRef: archive.sourceRef,
    replica: capturedDiskReplica(archive, readback),
    dockerImage: {
      engineId: binding.engineId,
      imageId: local.locationRef.slice("docker-image:".length),
      imageBytes: version.logicalBytes,
      releaseAuthority,
      parentVersionIds: version.parentVersionIds,
    },
  });
}

/** Selects a sealed upper layer and the Storage parent's verified target closure. */
export function dockerWorkspaceArchiveSelection(
  archive: ArchiveSelection,
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
  parent: VerifiedDockerWorkspaceParent | undefined,
): {
  selection: NativeArchiveSelection;
  retainedParent: RetainedArchiveParent;
} {
  const capture = confirmedDockerWorkspace(archive, readback, binding);
  const version = readback.version;
  if (!parent) throw new DeviceNativeArchiveUnavailable("pending");
  const root = objectRef.parse(parent.closure.root);
  if (
    version.parentVersionIds.length !== 1 ||
    version.parentVersionIds[0] !== parent.versionId ||
    parent.versionId === version.versionId ||
    root.source === "snapshot" ||
    ((root.source !== "artifact" || parent.blankSeedReplicaId !== undefined) &&
      (parent.ownerId !== archive.ownerId ||
        parent.slotId !== capture.slotId)) ||
    (parent.blankSeedReplicaId !== undefined && root.source !== "artifact") ||
    !Number.isSafeInteger(parent.closure.verifiedAtMs) ||
    parent.closure.verifiedAtMs <= 0 ||
    root.sizeBytes < 1 ||
    root.sizeBytes > 4 * 1024 * 1024
  )
    throw new Error(
      "Native archive parent differs from the saved Workspace lineage",
    );
  const retainedParent = {
    targetRef: opaque.parse(parent.targetRef),
    root,
    objects: parent.closure.objects.map((object) => objectRef.parse(object)),
  };
  opaque.parse(parent.closure.operationId);
  opaque.parse(parent.closure.replicaId);
  if (parent.blankSeedReplicaId !== undefined)
    opaque.parse(parent.blankSeedReplicaId);
  return {
    retainedParent,
    selection: nativeRequest.parse({
      operationId: archive.operationId,
      sourceRef: archive.sourceRef,
      replica: capturedDiskReplica(archive, readback),
      dockerWorkspace: {
        ...capture,
        parentVersionId: parent.versionId,
        parentRoot: root,
      },
    }),
  };
}

/** Selects a registered blank parent using its original confirmed child save. */
export function dockerBlankWorkspaceParentSelection(
  archive: Pick<ArchiveSelection, "ownerId" | "operationId">,
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
  seed: RegisteredBlankWorkspaceSeed | undefined,
): NativeArchiveSelection {
  const capture = confirmedDockerWorkspace(archive, readback, binding);
  if (!seed) throw new DeviceNativeArchiveUnavailable("pending");
  const { version, replicaRow } = seed;
  if (
    seed.ownerId !== archive.ownerId ||
    version.kind !== "workspace" ||
    version.slotId !== capture.slotId ||
    version.logicalBytes !== 0 ||
    version.parentVersionIds.length !== 0 ||
    readback.version.parentVersionIds.length !== 1 ||
    readback.version.parentVersionIds[0] !== version.versionId ||
    version.versionId === readback.version.versionId ||
    replicaRow.version_id !== version.versionId ||
    replicaRow.location_ref !== "blank:workspace" ||
    replicaRow.id === readback.replicaRow.id
  )
    throw new Error(
      "Registered blank seed differs from the saved Workspace lineage",
    );
  const child = capturedDiskReplica(archive, readback);
  return nativeRequest.parse({
    operationId: archive.operationId,
    sourceRef: replicaRow.id,
    replica: {
      ownerId: seed.ownerId,
      versionId: version.versionId,
      replicaId: replicaRow.id,
      evidenceId: replicaRow.id,
      stopPointId: child.stopPointId,
      source: "artifact",
    },
    dockerBlankWorkspace: { ...capture, child },
  });
}

/** Binds H's target readback to the exact published seed and owner slot. */
export function verifiedDockerBlankWorkspaceParent(
  selection: NativeArchiveSelection,
  plan: NativeArchivePlan,
  target: { targetRef: Id; replicaId: Id },
  closure: RegistryClosureProof,
): VerifiedDockerWorkspaceParent {
  opaque.parse(target.replicaId);
  const {
    operationId,
    sourceRef,
    replica: seed,
    dockerBlankWorkspace,
  } = nativeRequest.parse(selection);
  const root = objectRef.parse(closure.root);
  const planned = new Set(plan.objects.map(archiveObjectKey));
  const read = new Set(
    [root, ...closure.objects.map((object) => objectRef.parse(object))].map(
      archiveObjectKey,
    ),
  );
  if (
    !dockerBlankWorkspace ||
    seed.source !== "artifact" ||
    sourceRef !== seed.replicaId ||
    plan.operationId !== operationId ||
    plan.sourceRef !== sourceRef ||
    plan.retainedParent !== undefined ||
    closure.operationId !== operationId ||
    closure.replicaId !== target.replicaId ||
    root.source !== "artifact" ||
    !matchesParent(root, plan.manifest) ||
    !planned.has(archiveObjectKey(root)) ||
    planned.size !== plan.objects.length ||
    read.size !== planned.size ||
    [...read].some((object) => !planned.has(object)) ||
    !Number.isSafeInteger(closure.verifiedAtMs) ||
    closure.verifiedAtMs <= 0
  )
    throw new Error(
      "Blank Workspace publication differs from the verified seed closure",
    );
  return {
    targetRef: opaque.parse(target.targetRef),
    versionId: seed.versionId,
    ownerId: seed.ownerId,
    slotId: dockerBlankWorkspace.slotId,
    blankSeedReplicaId: seed.replicaId,
    closure,
  };
}

function confirmedDockerWorkspace(
  archive: Pick<ArchiveSelection, "ownerId">,
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
) {
  const { version, replica: local, save } = readback;
  if (
    version.kind !== "workspace" ||
    !local.locationRef.startsWith("docker-overlay:")
  )
    throw new DeviceNativeArchiveUnavailable("unsupported");
  const releaseAuthority = confirmedDockerCapture(archive, readback, binding);
  const slotId = opaque.parse(version.slotId);
  const saved = save.receipt.workspaces?.filter(
    (disk) => disk.slotId === slotId,
  );
  if (saved?.length !== 1 || saved[0]?.versionId !== version.versionId)
    throw new Error("Native archive authority differs from the confirmed save");
  return {
    engineId: binding.engineId,
    slotId,
    locationDigest:
      "sha256:" + createHash("sha256").update(local.locationRef).digest("hex"),
    releaseAuthority,
  };
}

function confirmedDockerCapture(
  archive: Pick<ArchiveSelection, "ownerId">,
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
) {
  const { version, replica: local, replicaRow, save } = readback;
  if (readback.ownerId !== archive.ownerId || save.ownerId !== archive.ownerId)
    throw new Error("Native archive owner differs from the saved replica");
  if (
    replicaRow.id !== local.replicaId ||
    replicaRow.version_id !== version.versionId ||
    replicaRow.location_ref !== local.locationRef
  )
    throw new Error(
      "Native archive evidence differs from the selected Storage replica",
    );
  if (!local.releaseAuthority || !save.returnConfirmation)
    throw new DeviceNativeArchiveUnavailable("pending");
  const authority = storageReleaseAuthority.parse(local.releaseAuthority);
  const originalFence = saveFence.parse(save.plan.fence);
  // Recovery can finish the original save under a newer capture fence. The
  // authenticated Runtime binding authorizes this read after the lease ends.
  const capture = authority.identity;
  if (
    save.id !== originalFence.operationId ||
    save.receipt.operationId !== save.id ||
    save.returnConfirmation.saveOperationId !== save.id ||
    save.returnConfirmation.stopPointId !== save.receipt.stopPointId ||
    !Number.isSafeInteger(save.returnConfirmation.releasedAtMs) ||
    save.returnConfirmation.releasedAtMs <= 0 ||
    JSON.stringify(authority.saveFence) !== JSON.stringify(originalFence) ||
    authority.nodeId !== binding.nodeId ||
    authority.nativeRuntimeNamespaceId !== binding.nativeRuntimeNamespaceId ||
    capture.installationId !== binding.installationId ||
    capture.runtimeIdentityId !== binding.runtimeIdentityId ||
    capture.connectionRevisionId !== binding.connectionRevisionId ||
    capture.allocationId !== originalFence.allocationId ||
    capture.generation !== originalFence.generation ||
    capture.controlVersion < originalFence.controlVersion ||
    (local.runtimeIdentityId !== undefined &&
      local.runtimeIdentityId !== capture.runtimeIdentityId) ||
    (local.nodeId !== undefined && local.nodeId !== authority.nodeId)
  )
    throw new Error("Native archive authority differs from the confirmed save");
  return authority;
}

/** Select a self-contained native VM disk from the exact original saved slot and current same-native enrollment.
 * Logical Storage parent IDs remain explicit even when the native archive contains complete disk bytes. */
export function vmDiskArchiveSelection(
  archive: ArchiveSelection,
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
  backendKind: "hyperv" | "tart",
): NativeArchiveSelection {
  const { version, replica: local, replicaRow, save } = readback;
  if (
    readback.ownerId !== archive.ownerId ||
    save.ownerId !== archive.ownerId ||
    archive.sourceRef !== local.replicaId ||
    replicaRow.id !== local.replicaId ||
    replicaRow.version_id !== version.versionId ||
    replicaRow.location_ref !== local.locationRef
  )
    throw new Error(
      "Native VM archive source identity differs from saved Storage",
    );
  const authority = vmReleaseAuthority.parse(local.releaseAuthority),
    capture = authority.identity,
    originalFence = saveFence.parse(save.plan.fence);
  if (
    authority.backendKind !== backendKind ||
    !save.returnConfirmation ||
    save.receipt.operationId !== save.id ||
    save.returnConfirmation.saveOperationId !== save.id ||
    save.returnConfirmation.stopPointId !== save.receipt.stopPointId ||
    !Number.isSafeInteger(save.returnConfirmation.releasedAtMs) ||
    save.returnConfirmation.releasedAtMs <= 0 ||
    JSON.stringify(authority.saveFence) !== JSON.stringify(originalFence) ||
    authority.nodeId !== binding.nodeId ||
    authority.nativeRuntimeNamespaceId !== binding.nativeRuntimeNamespaceId ||
    capture.installationId !== binding.installationId ||
    capture.runtimeIdentityId !== binding.runtimeIdentityId ||
    capture.allocationId !== originalFence.allocationId ||
    capture.generation !== originalFence.generation ||
    capture.controlVersion < originalFence.controlVersion ||
    (local.runtimeIdentityId !== undefined &&
      local.runtimeIdentityId !== capture.runtimeIdentityId) ||
    (local.nodeId !== undefined && local.nodeId !== authority.nodeId)
  )
    throw new Error("Native VM archive authority differs from confirmed save");
  const slot =
    version.kind === "system"
      ? { kind: "system" as const }
      : { kind: "workspace" as const, slotId: opaque.parse(version.slotId) };
  if (
    slot.kind === "system"
      ? save.receipt.system?.versionId !== version.versionId
      : save.receipt.workspaces?.filter(
          (w) => w.slotId === slot.slotId && w.versionId === version.versionId,
        ).length !== 1
  )
    throw new Error(
      "Native VM archive saved slot differs from Storage version",
    );
  return nativeRequest.parse({
    operationId: archive.operationId,
    sourceRef: archive.sourceRef,
    replica: capturedDiskReplica(archive, readback),
    vmDisk: {
      backendKind,
      locationRef: local.locationRef,
      releaseAuthority: authority,
      slot,
      parentVersionIds: version.parentVersionIds,
    },
  });
}

function capturedDiskReplica(
  archive: Pick<ArchiveSelection, "ownerId">,
  readback: DockerArchiveReadback,
) {
  return {
    ownerId: archive.ownerId,
    versionId: readback.version.versionId,
    replicaId: readback.replica.replicaId,
    stopPointId: readback.save.receipt.stopPointId,
    evidenceId: readback.replica.evidenceId,
    source: "delta" as const,
  };
}

export class DeviceNativeArchiveUnavailable extends Error {
  constructor(readonly status: "pending" | "unsupported") {
    super(`Native archive source is ${status}`);
  }
}

/** A provider-owned source opened from the authorized Storage selection. */
export class DeviceNativeArchiveSource {
  private readonly selection: z.output<typeof nativeRequest>;
  private plan: { session: AbortSignal; value: NativeArchivePlan } | undefined;

  constructor(
    private readonly channels: Pick<
      DeviceChannels,
      "call" | "commandState" | "currentSession"
    >,
    readonly enrollmentId: Id,
    readonly signal: AbortSignal,
    selection: NativeArchiveSelection,
    private readonly retainedParent?: RetainedArchiveParent,
  ) {
    this.selection = nativeRequest.parse(selection);
    if (
      !matchesParent(
        this.selection.dockerWorkspace?.parentRoot,
        retainedParent?.root,
      )
    )
      throw new Error(
        "Native archive selection is missing its retained parent",
      );
  }

  async describe(): Promise<NativeArchivePlan> {
    const session = this.readSession();
    if (this.plan?.session === session) return this.plan.value;
    const signal = AbortSignal.any([this.signal, session]);
    const result = await this.channels.call(
      this.enrollmentId,
      (id) => ({ type: "archive.describe", id }),
      signal,
      {
        request: { request: this.selection },
        maxBytes: 512 * 1024,
        decode: receipt.parse,
      },
    );
    signal.throwIfAborted();
    assertSourceAvailable(result);
    if (result.status !== "described" || !this.matches(result.request))
      throw new Error("Native archive description is unconfirmed");
    const { manifest, objects, manifests, retainedParent } = result.description;
    const members = new Set(objects.map(archiveObjectKey));
    const documents = new Set(
      manifests.map(({ object }) => archiveObjectKey(object)),
    );
    if (
      manifest.source !== this.selection.replica.source ||
      ((this.selection.dockerImage ||
        this.selection.dockerWorkspace ||
        this.selection.vmDisk) &&
        objects.some((object) => object.source !== "delta")) ||
      (this.selection.dockerBlankWorkspace &&
        objects.some((object) => object.source !== "artifact")) ||
      !matchesParent(this.retainedParent?.root, retainedParent) ||
      !documents.has(archiveObjectKey(manifest)) ||
      members.size !== objects.length ||
      documents.size !== manifests.length ||
      [...documents].some((key) => !members.has(key))
    )
      throw new Error("Native archive description is incomplete");
    const value = {
      operationId: this.selection.operationId,
      sourceRef: this.selection.sourceRef,
      manifest,
      objects,
      manifests,
      ...(this.retainedParent ? { retainedParent: this.retainedParent } : {}),
    };
    this.plan = { session, value };
    return value;
  }

  async upload(object: RegistryObjectRef, bind: BindUpload): Promise<void> {
    const read = this.readSession();
    const ref = objectRef.parse(object);
    await bind(async (upload, session) => {
      if (
        upload.taskId !== this.selection.operationId ||
        upload.digest !== ref.digest ||
        upload.bytes !== ref.sizeBytes
      )
        throw new Error(
          "Native archive upload grant differs from the selection",
        );
      const signal = AbortSignal.any([this.signal, read, session]);
      const result = await this.channels.call(
        this.enrollmentId,
        (id) => ({ type: "archive.upload", id }),
        signal,
        {
          request: { request: this.selection, object: ref, upload },
          maxBytes: 4096,
          decode: receipt.parse,
        },
      );
      signal.throwIfAborted();
      assertSourceAvailable(result);
      if (result.status !== "uploaded" || !this.matches(result.request))
        throw new Error("Native archive upload is unconfirmed");
    });
  }

  private matches(request: z.output<typeof nativeRequest>) {
    // Both selections are parsed by the same strict schema and key order.
    return JSON.stringify(request) === JSON.stringify(this.selection);
  }

  private readSession(): AbortSignal {
    const state = this.channels.commandState(this.enrollmentId, [
      "archive.describe",
      "archive.upload",
    ]);
    if (state !== "ready")
      throw new DeviceNativeArchiveUnavailable(
        state === "driver_unavailable" ? "unsupported" : "pending",
      );
    const current = this.channels.currentSession(this.enrollmentId);
    if (!current || current.aborted)
      throw new DeviceNativeArchiveUnavailable("pending");
    this.signal.throwIfAborted();
    return current;
  }
}

function matchesParent(
  left: RegistryObjectRef | undefined,
  right: RegistryObjectRef | undefined,
) {
  return left && right
    ? archiveObjectKey(left) === archiveObjectKey(right)
    : left === right;
}

function assertSourceAvailable(result: z.output<typeof receipt>) {
  if (result.status === "pending" || result.status === "unsupported") {
    throw new DeviceNativeArchiveUnavailable(result.status);
  }
}
