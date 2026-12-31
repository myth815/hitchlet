import type { Duplex } from "node:stream";
import {
  ArtifactRepositorySchema,
  ArtifactTagSchema,
  OciDigestSchema,
  SaveArtifactSourceSchema,
  type ArtifactRegistryCredential,
  type Id,
} from "@hitchlet/contracts";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import {
  ArtifactRegistryError,
  OciRegistrySession,
} from "@hitchlet/oci-client";
import { z } from "zod";
import type { DeviceChannels } from "../../../entrypoints/device-channel/channels.js";
import {
  archiveChunkBytes,
  RegistryBlobUpload,
} from "./registry-blob-upload.js";
import {
  RegistryManifestUpload,
  archiveManifestMediaType,
  type ArchiveManifestMediaType,
} from "./registry-manifest-upload.js";

const descriptor = z
  .object({
    taskId: z.string().min(1).max(128),
    digest: OciDigestSchema,
    bytes: z.number().int().safe().nonnegative(),
  })
  .strict();
const grant = descriptor.extend({ enrollmentId: z.string().min(1) });
const blobDescriptor = descriptor.omit({ taskId: true });
const frameLimit = 1024;
const inactivityMs = 120_000;

type Grant = z.input<typeof grant>;
type DeviceUpload = z.infer<typeof descriptor> & { readonly serviceId: string };
export type BindUpload = (
  launch: (upload: DeviceUpload, session: AbortSignal) => Promise<void>,
) => Promise<void>;
type ArchiveChannels = Pick<DeviceChannels, "currentSession" | "withService">;
type ArchiveTarget = {
  readonly origin: string;
  readonly repository: string;
  readonly credential?: ArtifactRegistryCredential;
};
type ArchiveReader = {
  read(
    offset: number,
    length: number,
    signal: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>>;
  close(): Promise<void>;
};
type NativeReader = (
  object: RegistryObjectRef,
  signal: AbortSignal,
) => Promise<ArchiveReader | undefined>;
export type ArchiveManifest = {
  readonly object: RegistryObjectRef;
  readonly mediaType: ArchiveManifestMediaType;
};
export type RetainedArchiveParent = {
  readonly targetRef: Id;
  readonly root: RegistryObjectRef;
  readonly objects: readonly RegistryObjectRef[];
};
export type ArchivePlan = {
  readonly operationId: Id;
  readonly sourceRef: Id;
  readonly objects: readonly RegistryObjectRef[];
  readonly manifests: readonly ArchiveManifest[];
  readonly retainedParent?: RetainedArchiveParent;
};
type ArchiveSource = {
  readonly signal: AbortSignal;
  describe(): Promise<ArchivePlan>;
} & (
  | {
      readonly enrollmentId: Id;
      openDirect?: NativeReader;
      upload(object: RegistryObjectRef, bind: BindUpload): Promise<void>;
    }
  | {
      readonly enrollmentId?: never;
      readonly upload?: never;
      openDirect: NativeReader;
    }
);
type Reply =
  | { readonly state: "ready" | "stored"; readonly offset: number }
  | { readonly state: "rejected" | "retry" };

class InvalidUpload extends Error {}

type ManifestPublication = {
  readonly mediaType: ArchiveManifestMediaType;
  readonly pinTag: string;
};
type UploadState = Pick<
  RegistryBlobUpload,
  "stored" | "position" | "append" | "finish" | "cancel"
>;

/** Transfers the objects selected by Storage to the Registry location selected by its owner. */
export class RegistryArchiveTransfer {
  constructor(
    private readonly channels: ArchiveChannels,
    private readonly ports: {
      resolveSource(operationId: Id, sourceRef: Id): Promise<ArchiveSource>;
      resolveTarget(
        targetRef: Id,
        source: RegistryObjectRef["source"],
      ): Promise<ArchiveTarget>;
      registryPinTag?(digest: RegistryObjectRef["digest"]): string;
    },
  ) {}

  async transferObjects(
    operationId: Id,
    sourceRef: Id,
    targetRef: Id,
    objects: readonly RegistryObjectRef[],
  ): Promise<void> {
    if (objects.length === 0) return;
    const source = await this.ports.resolveSource(operationId, sourceRef);
    const plan = await source.describe();
    const planned = new Set(plan.objects.map(archiveObjectKey));
    const requested = new Set(objects.map(archiveObjectKey));
    const manifests = new Map(
      plan.manifests.map(({ object, mediaType }) => [
        archiveObjectKey(object),
        mediaType,
      ]),
    );
    if (
      plan.operationId !== operationId ||
      plan.sourceRef !== sourceRef ||
      planned.size !== plan.objects.length ||
      requested.size !== objects.length ||
      planned.size !== requested.size ||
      !objects.every((object) => planned.has(archiveObjectKey(object))) ||
      manifests.size !== plan.manifests.length ||
      [...manifests.keys()].some((ref) => !planned.has(ref))
    )
      throw new Error(
        "Native archive transfer differs from the authorized closure",
      );

    if (plan.retainedParent)
      await this.verifyRetainedParent(
        targetRef,
        plan.retainedParent,
        source.signal,
      );

    for (const object of plan.objects) {
      source.signal.throwIfAborted();
      const mediaType = manifests.get(archiveObjectKey(object));
      const pinTag = mediaType && this.ports.registryPinTag?.(object.digest);
      if (mediaType && !pinTag)
        throw new Error("Registry manifest pinning is unavailable");
      const publication =
        mediaType && pinTag ? { mediaType, pinTag } : undefined;
      const target = await this.ports.resolveTarget(targetRef, object.source);
      const tasks = new RegistryUploadTasks(this.channels, target);
      const blob = { digest: object.digest, bytes: object.sizeBytes };
      const reader = await source.openDirect?.(object, source.signal);
      if (reader) {
        await tasks.withReader(blob, reader, source.signal, publication);
        continue;
      }
      const { enrollmentId, upload } = source;
      if (enrollmentId === undefined || upload === undefined)
        throw new Error("Native archive source is unavailable");
      await tasks.withTask(
        {
          taskId: operationId,
          enrollmentId,
          ...blob,
        },
        source.signal,
        (bind) => upload.call(source, object, bind),
        publication,
      );
    }
  }

  private async verifyRetainedParent(
    targetRef: Id,
    parent: RetainedArchiveParent,
    signal: AbortSignal,
  ) {
    if (parent.targetRef !== targetRef || !this.ports.registryPinTag)
      throw new Error(
        "Native archive parent is not verified at its archive target",
      );
    const sessions = new Map<RegistryObjectRef["source"], OciRegistrySession>();
    const session = async (source: RegistryObjectRef["source"]) => {
      const existing = sessions.get(source);
      if (existing) return existing;
      const target = await this.ports.resolveTarget(targetRef, source);
      const read = new OciRegistrySession(
        SaveArtifactSourceSchema.shape.origin.parse(target.origin),
        ArtifactRepositorySchema.parse(target.repository),
        target.credential,
        fetch,
      );
      sessions.set(source, read);
      return read;
    };
    const root = parent.root;
    const digest = OciDigestSchema.parse(root.digest);
    const pin = ArtifactTagSchema.parse(this.ports.registryPinTag(digest));
    if (!pin.includes(digest.slice(7)))
      throw new ArtifactRegistryError("artifact_invalid");
    const registry = await session(root.source);
    await requireParentObject(
      registry,
      root,
      `/manifests/${pin}`,
      signal,
      true,
    );
    await requireParentObject(
      registry,
      root,
      `/manifests/${digest}`,
      signal,
      true,
    );
    for (const object of parent.objects) {
      if (archiveObjectKey(object) === archiveObjectKey(root)) continue;
      const repository = await session(object.source);
      const ref = OciDigestSchema.parse(object.digest);
      if (
        !(await archiveParentHead(
          repository,
          object,
          `/blobs/${ref}`,
          signal,
          false,
        ))
      )
        await requireParentObject(
          repository,
          object,
          `/manifests/${ref}`,
          signal,
          true,
        );
    }
  }
}

async function requireParentObject(
  registry: OciRegistrySession,
  object: RegistryObjectRef,
  path: string,
  signal: AbortSignal,
  manifest: boolean,
) {
  if (!(await archiveParentHead(registry, object, path, signal, manifest)))
    throw new ArtifactRegistryError("artifact_missing");
}

async function archiveParentHead(
  registry: OciRegistrySession,
  object: RegistryObjectRef,
  path: string,
  signal: AbortSignal,
  manifest: boolean,
) {
  const response = await registry.request(registry.path(path), {
    method: "HEAD",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    ...(manifest
      ? { headers: { Accept: archiveManifestMediaType.options.join(", ") } }
      : {}),
  });
  await response.body?.cancel();
  if (response.status === 404) return false;
  if (
    response.status !== 200 ||
    response.headers.get("Docker-Content-Digest") !== object.digest ||
    response.headers.get("Content-Length") !== String(object.sizeBytes) ||
    (manifest &&
      !archiveManifestMediaType.safeParse(
        response.headers.get("Content-Type")?.split(";")[0],
      ).success)
  )
    throw new ArtifactRegistryError(
      response.status >= 500 ? "registry_unavailable" : "artifact_invalid",
    );
  return true;
}

/** Opens one authorized archive blob on the Controller's Registry source. */
export class RegistryUploadTasks {
  private readonly origin: string;
  private readonly repository: string;

  constructor(
    private readonly channels: ArchiveChannels,
    private readonly target: ArchiveTarget,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.origin = SaveArtifactSourceSchema.shape.origin.parse(target.origin);
    this.repository = ArtifactRepositorySchema.parse(target.repository);
  }

  /** Stores content already available to the Controller through a scoped native reader. */
  async withReader(
    input: z.input<typeof blobDescriptor>,
    reader: ArchiveReader,
    signal: AbortSignal,
    manifest?: ManifestPublication,
  ): Promise<void> {
    let upload: UploadState | undefined;
    try {
      const blob = blobDescriptor.parse(input);
      signal.throwIfAborted();
      upload = this.openUpload(blob, manifest);
      let offset = await upload.position(signal);
      if (upload.stored) return;
      while (offset < blob.bytes) {
        signal.throwIfAborted();
        const length = Math.min(archiveChunkBytes, blob.bytes - offset);
        const data = await reader.read(offset, length, signal);
        if (data.byteLength !== length)
          throw new ArtifactRegistryError("artifact_invalid");
        await upload.append(data, signal);
        offset += length;
      }
      await upload.finish(signal);
    } finally {
      await upload?.cancel(AbortSignal.timeout(5_000)).catch(() => {});
      await reader.close();
    }
  }

  /** The caller owns the grant and retry lifetime. Re-bind the same task after
   * control reconnect and send the new descriptor through the archive command. */
  async withTask(
    input: Grant,
    signal: AbortSignal,
    run: (bind: BindUpload) => Promise<void>,
    manifest?: ManifestPublication,
  ): Promise<{ readonly digest: string; readonly bytes: number }> {
    const { enrollmentId, ...blob } = grant.parse(input);
    signal.throwIfAborted();
    const closeTask = new AbortController();
    const task = AbortSignal.any([signal, closeTask.signal]);
    const upload = this.openUpload(blob, manifest);
    let active: Promise<void> | undefined;
    const bind: BindUpload = async (launch) => {
      task.throwIfAborted();
      const session = this.channels.currentSession(enrollmentId);
      if (!session) throw new Error("Device unavailable for archive upload");
      const binding = AbortSignal.any([task, session]);
      await this.channels.withService(
        enrollmentId,
        binding,
        async (stream, connection) => {
          if (active) {
            await respond(stream, { state: "retry" });
            return;
          }
          active = serveUpload(stream, connection, binding, blob, upload);
          try {
            await active;
          } finally {
            active = undefined;
          }
        },
        (serviceId) => launch({ ...blob, serviceId }, binding),
      );
    };
    try {
      await run(bind);
      task.throwIfAborted();
      if (!upload.stored) throw new Error("Archive upload is unconfirmed");
      return { digest: blob.digest, bytes: blob.bytes };
    } finally {
      closeTask.abort();
      await active?.catch(() => {});
      // Cancellation revokes the service immediately. The native upload may
      // already be committed or need to expire if the Registry is unavailable.
      await upload.cancel(AbortSignal.timeout(5_000)).catch(() => {});
    }
  }

  private openUpload(
    blob: z.output<typeof blobDescriptor>,
    manifest?: ManifestPublication,
  ): UploadState {
    const registry = new OciRegistrySession(
      this.origin,
      this.repository,
      this.target.credential,
      this.fetcher,
      true,
    );
    return manifest
      ? new RegistryManifestUpload(
          registry,
          blob,
          manifest.mediaType,
          manifest.pinTag,
        )
      : new RegistryBlobUpload(registry, this.origin, blob);
  }
}

export function archiveObjectKey(ref: RegistryObjectRef): string {
  return `${ref.source}/${ref.digest}/${ref.sizeBytes}`;
}

async function serveUpload(
  stream: Duplex,
  connection: AbortSignal,
  binding: AbortSignal,
  blob: z.infer<typeof descriptor>,
  upload: UploadState,
) {
  const reader = new ArchiveBytes(stream);
  const timer = setTimeout(() => stream.destroy(), inactivityMs).unref();
  try {
    // Two-byte descriptor length, JSON descriptor, then repeated binary
    // [uint64 offset, uint32 length, payload] frames. Zero length commits.
    const length = (await reader.read(2)).readUInt16BE();
    if (length === 0 || length > frameLimit) throw new InvalidUpload();
    const requested = parseDescriptor(await reader.read(length));
    if (
      requested.taskId !== blob.taskId ||
      requested.digest !== blob.digest ||
      requested.bytes !== blob.bytes
    )
      throw new InvalidUpload();

    connection.throwIfAborted();
    timer.refresh();
    let offset = await upload.position(binding);
    if (upload.stored) {
      await respond(stream, { state: "stored", offset });
      return;
    }
    await respond(stream, { state: "ready", offset });

    for (;;) {
      timer.refresh();
      const header = await reader.read(12);
      const size = header.readUInt32BE(8);
      if (
        header.readBigUInt64BE() !== BigInt(offset) ||
        size > archiveChunkBytes ||
        size > blob.bytes - offset ||
        (size === 0 && offset !== blob.bytes)
      )
        throw new InvalidUpload();
      if (size === 0) {
        connection.throwIfAborted();
        await upload.finish(binding);
        await respond(stream, { state: "stored", offset });
        return;
      }

      const chunk = await reader.read(size);
      connection.throwIfAborted();
      timer.refresh();
      // A fully received chunk may finish upstream after a data-socket loss.
      // The next stream queries the Registry after this write has settled.
      await upload.append(chunk, binding);
      offset += size;
      await respond(stream, { state: "ready", offset });
    }
  } catch (error) {
    if (connection.aborted || stream.destroyed) return;
    const rejected =
      error instanceof InvalidUpload ||
      (error instanceof ArtifactRegistryError &&
        error.reason !== "registry_unavailable");
    await respond(stream, { state: rejected ? "rejected" : "retry" });
  } finally {
    clearTimeout(timer);
  }
}

function respond(stream: Duplex, reply: Reply) {
  return new Promise<void>((resolve, reject) => {
    stream.write(Buffer.from(JSON.stringify(reply)), (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function parseDescriptor(frame: Buffer) {
  try {
    const data: unknown = JSON.parse(frame.toString("utf8"));
    return descriptor.parse(data);
  } catch {
    throw new InvalidUpload();
  }
}

/** Reads bounded records across the service's WebSocket frames. */
class ArchiveBytes {
  private readonly input: AsyncIterator<Buffer>;
  private remainder: Buffer = Buffer.alloc(0);

  constructor(stream: Duplex) {
    this.input = stream.iterator({ destroyOnReturn: false });
  }

  async read(size: number) {
    const bytes = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      if (this.remainder.length === 0) {
        const chunk = await this.input.next();
        if (chunk.done) throw new Error("Archive upload stream closed");
        this.remainder = chunk.value;
      }
      const count = this.remainder.copy(bytes, written, 0, size - written);
      this.remainder = this.remainder.subarray(count);
      written += count;
    }
    return bytes;
  }
}
