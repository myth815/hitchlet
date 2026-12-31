import { OciDigestSchema, type Id } from "@hitchlet/contracts";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import { z } from "zod";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import { archiveManifestMediaType } from "./registry-manifest-upload.js";
import {
  archiveObjectKey,
  type ArchivePlan,
  type BindUpload,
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
  })
  .strict();
const objectRef = z
  .object({
    source: sourceKind,
    digest: OciDigestSchema,
    sizeBytes: z.number().int().safe().nonnegative(),
  })
  .strict();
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
    parentVersionIds: readonly Id[];
  };
  replica: {
    replicaId: Id;
    evidenceId: Id;
    locationRef: string;
    runtimeIdentityId?: Id;
    nodeId?: Id;
    retainedBytes?: number;
    releaseAuthority?: unknown;
  };
  save: OriginalSaveReadback;
}>;

type DockerArchiveBinding = Readonly<{
  engineId: string;
  nodeId: Id;
  nativeRuntimeNamespaceId: Id;
  installationId: Id;
  runtimeIdentityId: Id;
  connectionRevisionId: Id;
}>;

/** Builds the device command from persisted Storage and current enrollment readback. */
export function dockerImageArchiveSelection(
  archive: { operationId: Id; sourceRef: Id; ownerId: Id },
  readback: DockerArchiveReadback,
  binding: DockerArchiveBinding,
): NativeArchiveSelection {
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
  if (
    version.kind !== "system" ||
    !local.locationRef.startsWith("docker-image:")
  )
    throw new DeviceNativeArchiveUnavailable("unsupported");
  if (
    !local.releaseAuthority ||
    !save.returnConfirmation ||
    local.retainedBytes === undefined
  )
    throw new DeviceNativeArchiveUnavailable("pending");
  const authority = storageReleaseAuthority.parse(local.releaseAuthority);
  const originalFence = saveFence.parse(save.plan.fence);
  const identity = authority.identity;
  if (
    save.id !== originalFence.operationId ||
    save.receipt.operationId !== save.id ||
    save.receipt.system?.versionId !== version.versionId ||
    save.returnConfirmation.saveOperationId !== save.id ||
    save.returnConfirmation.stopPointId !== save.receipt.stopPointId ||
    !Number.isSafeInteger(save.returnConfirmation.releasedAtMs) ||
    save.returnConfirmation.releasedAtMs <= 0 ||
    JSON.stringify(authority.saveFence) !== JSON.stringify(originalFence) ||
    authority.nodeId !== binding.nodeId ||
    authority.nativeRuntimeNamespaceId !== binding.nativeRuntimeNamespaceId ||
    identity.installationId !== binding.installationId ||
    identity.runtimeIdentityId !== binding.runtimeIdentityId ||
    identity.connectionRevisionId !== binding.connectionRevisionId ||
    identity.allocationId !== originalFence.allocationId ||
    identity.generation !== originalFence.generation ||
    identity.controlVersion > originalFence.controlVersion ||
    (local.runtimeIdentityId !== undefined &&
      local.runtimeIdentityId !== identity.runtimeIdentityId) ||
    (local.nodeId !== undefined && local.nodeId !== authority.nodeId)
  )
    throw new Error("Native archive authority differs from the confirmed save");
  return nativeRequest.parse({
    operationId: archive.operationId,
    sourceRef: archive.sourceRef,
    replica: {
      ownerId: archive.ownerId,
      versionId: version.versionId,
      replicaId: local.replicaId,
      stopPointId: save.receipt.stopPointId,
      evidenceId: local.evidenceId,
      source: "snapshot",
    },
    dockerImage: {
      engineId: binding.engineId,
      imageId: local.locationRef.slice("docker-image:".length),
      imageBytes: local.retainedBytes,
      releaseAuthority: authority,
      parentVersionIds: version.parentVersionIds,
    },
  });
}

export class DeviceNativeArchiveUnavailable extends Error {
  constructor(readonly status: "pending" | "unsupported") {
    super(`Native archive source is ${status}`);
  }
}

/** A provider-owned source opened from the authorized Storage selection. */
export class DeviceNativeArchiveSource {
  private readonly selection: z.output<typeof nativeRequest>;
  private plan: NativeArchivePlan | undefined;

  constructor(
    private readonly channels: Pick<DeviceChannels, "call" | "commandState">,
    readonly enrollmentId: Id,
    readonly signal: AbortSignal,
    selection: NativeArchiveSelection,
  ) {
    this.selection = nativeRequest.parse(selection);
  }

  async describe(): Promise<NativeArchivePlan> {
    if (this.plan) return this.plan;
    this.assertCommandsAvailable();
    const result = await this.channels.call(
      this.enrollmentId,
      (id) => ({ type: "archive.describe", id }),
      this.signal,
      {
        request: { request: this.selection },
        maxBytes: 512 * 1024,
        decode: receipt.parse,
      },
    );
    assertSourceAvailable(result);
    if (result.status !== "described" || !this.matches(result.request))
      throw new Error("Native archive description is unconfirmed");
    const { manifest, objects, manifests } = result.description;
    const members = new Set(objects.map(archiveObjectKey));
    const documents = new Set(
      manifests.map(({ object }) => archiveObjectKey(object)),
    );
    if (
      manifest.source !== this.selection.replica.source ||
      !documents.has(archiveObjectKey(manifest)) ||
      members.size !== objects.length ||
      documents.size !== manifests.length ||
      [...documents].some((key) => !members.has(key))
    )
      throw new Error("Native archive description is incomplete");
    this.plan = {
      operationId: this.selection.operationId,
      sourceRef: this.selection.sourceRef,
      ...result.description,
    };
    return this.plan;
  }

  async upload(object: RegistryObjectRef, bind: BindUpload): Promise<void> {
    this.assertCommandsAvailable();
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
      const result = await this.channels.call(
        this.enrollmentId,
        (id) => ({ type: "archive.upload", id }),
        session,
        {
          request: { request: this.selection, object: ref, upload },
          maxBytes: 4096,
          decode: receipt.parse,
        },
      );
      assertSourceAvailable(result);
      if (result.status !== "uploaded" || !this.matches(result.request))
        throw new Error("Native archive upload is unconfirmed");
    });
  }

  private matches(request: z.output<typeof nativeRequest>) {
    // Both selections are parsed by the same strict schema and key order.
    return JSON.stringify(request) === JSON.stringify(this.selection);
  }

  private assertCommandsAvailable() {
    const state = this.channels.commandState(this.enrollmentId, [
      "archive.describe",
      "archive.upload",
    ]);
    if (state !== "ready")
      throw new DeviceNativeArchiveUnavailable(
        state === "driver_unavailable" ? "unsupported" : "pending",
      );
  }
}

function assertSourceAvailable(result: z.output<typeof receipt>) {
  if (result.status === "pending" || result.status === "unsupported") {
    throw new DeviceNativeArchiveUnavailable(result.status);
  }
}
