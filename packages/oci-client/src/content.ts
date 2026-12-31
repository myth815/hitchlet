import { createHash } from "node:crypto";
import {
  ArtifactRepositorySchema,
  ArtifactTagSchema,
  OciDigestSchema,
  type ArtifactRegistryCredential,
} from "@hitchlet/contracts";
import { z } from "zod";
import { ArtifactRegistryError, OciRegistrySession } from "./session.js";

export const ociManifestType = "application/vnd.oci.image.manifest.v1+json";
export const ociIndexType = "application/vnd.oci.image.index.v1+json";
const indexTypes = [
  ociIndexType,
  "application/vnd.docker.distribution.manifest.list.v2+json",
] as const;
const imageTypes = [
  ociManifestType,
  "application/vnd.docker.distribution.manifest.v2+json",
] as const;
const accept = [...indexTypes, ...imageTypes].join(", ");
const manifestLimit = 4 * 1024 * 1024;

export const privateRegistryPrefix = "hitchlet-private/";
const pinPrefix = "hitchlet-content-sha256-";
const annotations = z.record(z.string(), z.string());
const descriptorSchema = z.object({
  mediaType: z.string().min(1),
  digest: OciDigestSchema,
  size: z.number().int().nonnegative(),
  annotations: annotations.optional(),
});
export type OciDescriptor = z.infer<typeof descriptorSchema>;
const manifestSchema = z.discriminatedUnion("mediaType", [
  z.object({
    schemaVersion: z.literal(2),
    mediaType: z.enum(indexTypes),
    artifactType: z.string().optional(),
    annotations: annotations.optional(),
    subject: descriptorSchema.optional(),
    manifests: z.array(descriptorSchema),
  }),
  z.object({
    schemaVersion: z.literal(2),
    mediaType: z.enum(imageTypes),
    artifactType: z.string().optional(),
    annotations: annotations.optional(),
    subject: descriptorSchema.optional(),
    config: descriptorSchema,
    layers: z.array(descriptorSchema),
  }),
]);
export type OciDocument = z.infer<typeof manifestSchema>;
export interface OciManifest {
  readonly descriptor: OciDescriptor;
  readonly document: OciDocument;
  readonly bytes: Buffer;
}

/** Repository access already scoped by the caller to one authorized location. */
export interface OciContentRepository {
  manifest(reference: string): Promise<OciManifest>;
  hasBlob(descriptor: OciDescriptor): Promise<boolean>;
  openBlob(descriptor: OciDescriptor): ReadableStream<Uint8Array>;
  putBlob(
    descriptor: OciDescriptor,
    open: () => ReadableStream<Uint8Array>,
  ): Promise<void>;
  pin(manifest: OciManifest): Promise<void>;
}

export function contentDescriptor(
  mediaType: string,
  bytes: Uint8Array,
): OciDescriptor {
  return {
    mediaType,
    digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
    size: bytes.byteLength,
  };
}

export function registryPinTag(digest: string): string {
  return pinPrefix + OciDigestSchema.parse(digest).slice("sha256:".length);
}

export function isRegistryPinTag(reference: string): boolean {
  return reference.startsWith(pinPrefix);
}

export function encodeManifest(document: OciDocument): OciManifest {
  return decodeManifest(
    Buffer.from(JSON.stringify(document)),
    document.mediaType,
  );
}

function decodeManifest(bytes: Buffer, mediaType: string): OciManifest {
  if (bytes.length > manifestLimit) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  const parsed = manifestSchema.safeParse({ mediaType, ...value });
  if (!parsed.success || parsed.data.mediaType !== mediaType) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  return {
    descriptor: contentDescriptor(mediaType, bytes),
    document: parsed.data,
    bytes,
  };
}

export function checkDescriptor(
  expected: OciDescriptor,
  actual: OciDescriptor,
): void {
  if (
    expected.mediaType !== actual.mediaType ||
    expected.digest !== actual.digest ||
    expected.size !== actual.size
  ) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
}

async function expectStatus(response: Response, status: number): Promise<void> {
  if (response.status === status) {
    return;
  }
  await response.body?.cancel();
  if (response.status === 401 || response.status === 403) {
    throw new ArtifactRegistryError("registry_auth_required");
  }
  if (response.status === 404) {
    throw new ArtifactRegistryError("artifact_missing");
  }
  if (response.status === 400 || response.status === 422) {
    throw new ArtifactRegistryError("artifact_invalid");
  }
  throw new ArtifactRegistryError(
    "registry_unavailable",
    [502, 503, 504].includes(response.status),
  );
}

export async function collectBytes(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Buffer> {
  const reader = stream.getReader();
  const buffers: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) {
        return Buffer.concat(buffers, size);
      }
      size += item.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new ArtifactRegistryError("artifact_invalid");
      }
      buffers.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
}

export function bytesBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export function verifyBlobStream(
  descriptor: OciDescriptor,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const hash = createHash("sha256");
  let size = 0;
  return body.pipeThrough(
    new TransformStream({
      transform(bytes, controller) {
        size += bytes.byteLength;
        if (size > descriptor.size) {
          throw new ArtifactRegistryError("artifact_invalid");
        }
        hash.update(bytes);
        controller.enqueue(bytes);
      },
      flush() {
        if (
          size !== descriptor.size ||
          "sha256:" + hash.digest("hex") !== descriptor.digest
        ) {
          throw new ArtifactRegistryError("artifact_invalid");
        }
      },
    }),
  );
}

/** OCI access for immutable content in a configured Registry repository. */
export class DistributionRepository implements OciContentRepository {
  private readonly session: OciRegistrySession;

  public constructor(
    private readonly origin: string,
    repository: string,
    credential?: ArtifactRegistryCredential,
    fetcher: typeof fetch = fetch,
    write: boolean = false,
  ) {
    const endpoint = URL.parse(origin);
    if (
      !endpoint ||
      endpoint.origin !== origin ||
      !["https:", "http:"].includes(endpoint.protocol)
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    this.session = new OciRegistrySession(
      origin,
      ArtifactRepositorySchema.parse(repository),
      credential,
      fetcher,
      write,
    );
  }

  public async manifest(reference: string): Promise<OciManifest> {
    if (
      !OciDigestSchema.safeParse(reference).success &&
      !ArtifactTagSchema.safeParse(reference).success
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const response = await this.session.request(
      this.session.path("/manifests/" + reference),
      {
        redirect: "error",
        headers: { Accept: accept },
      },
    );
    await expectStatus(response, 200);
    if (!response.body) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const bytes = await collectBytes(response.body, manifestLimit);
    const document = decodeManifest(
      bytes,
      response.headers.get("content-type")?.split(";")[0]?.trim() ?? "",
    );
    const expected = response.headers.get("docker-content-digest");
    if (
      (expected && expected !== document.descriptor.digest) ||
      (reference.startsWith("sha256:") &&
        reference !== document.descriptor.digest)
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    return document;
  }

  public async hasBlob(descriptor: OciDescriptor): Promise<boolean> {
    const response = await this.session.request(this.blobPath(descriptor), {
      method: "HEAD",
      redirect: "error",
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return false;
    }
    await expectStatus(response, 200);
    const digest = response.headers.get("docker-content-digest");
    if (
      digest !== descriptor.digest ||
      response.headers.get("content-length") !== String(descriptor.size)
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    return true;
  }

  public openBlob(descriptor: OciDescriptor): ReadableStream<Uint8Array> {
    const cancel = new AbortController();
    const fetchBody = this.session
      .request(this.blobPath(descriptor), {
        signal: cancel.signal,
      })
      .then(
        async (response): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
          await expectStatus(response, 200);
          if (!response.body) {
            throw new ArtifactRegistryError("artifact_invalid");
          }
          return response.body.getReader();
        },
      );
    return new ReadableStream({
      async pull(controller) {
        const reader = await fetchBody;
        try {
          const item = await reader.read();
          if (item.done) {
            reader.releaseLock();
            controller.close();
          } else {
            controller.enqueue(item.value);
          }
        } catch (error) {
          reader.releaseLock();
          throw error;
        }
      },
      async cancel(reason) {
        cancel.abort();
        const reader = await fetchBody.catch(() => undefined);
        if (reader) {
          await reader.cancel(reason).catch(() => undefined);
        }
      },
    });
  }

  public async putBlob(
    descriptor: OciDescriptor,
    open: () => ReadableStream<Uint8Array>,
  ): Promise<void> {
    if (await this.hasBlob(descriptor)) {
      return;
    }
    const path = this.session.path("/blobs/uploads/");
    const begin = await this.session.request(path, { method: "POST" });
    await expectStatus(begin, 202);
    const location = URL.parse(
      begin.headers.get("location") ?? "",
      this.origin,
    );
    await begin.body?.cancel();
    if (
      !location ||
      location.origin !== this.origin ||
      !location.pathname.startsWith(path) ||
      location.pathname === path ||
      location.username ||
      location.password ||
      location.hash
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    location.searchParams.set("digest", descriptor.digest);
    const uploaded = await this.session.request(
      location,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(descriptor.size),
        },
        signal: null,
      },
      () => verifyBlobStream(descriptor, open()),
    );
    await expectStatus(uploaded, 201);
    const digest = uploaded.headers.get("docker-content-digest");
    await uploaded.body?.cancel();
    if (digest !== descriptor.digest) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
  }

  public async pin(manifest: OciManifest): Promise<void> {
    const { descriptor, bytes } = manifest;
    const tag = registryPinTag(descriptor.digest);
    const existing = await this.manifest(tag).catch((error: unknown) => {
      if (
        error instanceof ArtifactRegistryError &&
        error.reason === "artifact_missing"
      ) {
        return undefined;
      }
      throw error;
    });
    if (existing) {
      checkDescriptor(descriptor, existing.descriptor);
      return;
    }
    checkDescriptor(descriptor, contentDescriptor(descriptor.mediaType, bytes));
    const response = await this.session.request(
      this.session.path("/manifests/" + tag),
      {
        method: "PUT",
        body: bytes.toString("utf8"),
        headers: { "Content-Type": descriptor.mediaType },
      },
    );
    await expectStatus(response, 201);
    await response.body?.cancel();
    checkDescriptor(descriptor, (await this.manifest(tag)).descriptor);
  }

  private blobPath(descriptor: OciDescriptor): string {
    return this.session.path(
      "/blobs/" + OciDigestSchema.parse(descriptor.digest),
    );
  }
}
