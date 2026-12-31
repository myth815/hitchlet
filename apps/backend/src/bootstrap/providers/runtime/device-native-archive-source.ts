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
const nativeRequest = z
  .object({
    operationId: opaque,
    sourceRef: opaque,
    replica,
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
]);

export type NativeArchiveSelection = z.input<typeof nativeRequest>;
type NativeArchivePlan = ArchivePlan & { readonly manifest: RegistryObjectRef };

/** A provider-owned source opened from the authorized Storage selection. */
export class DeviceNativeArchiveSource {
  private readonly selection: z.output<typeof nativeRequest>;
  private plan: NativeArchivePlan | undefined;

  constructor(
    private readonly channels: Pick<DeviceChannels, "call">,
    readonly enrollmentId: Id,
    readonly signal: AbortSignal,
    selection: NativeArchiveSelection,
  ) {
    this.selection = nativeRequest.parse(selection);
  }

  async describe(): Promise<NativeArchivePlan> {
    if (this.plan) return this.plan;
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
      if (result.status !== "uploaded" || !this.matches(result.request))
        throw new Error("Native archive upload is unconfirmed");
    });
  }

  private matches(request: z.output<typeof nativeRequest>) {
    // Both selections are parsed by the same strict schema and key order.
    return JSON.stringify(request) === JSON.stringify(this.selection);
  }
}
