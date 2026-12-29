import {
  dockerImageReferencePath,
  ImageCachePortError,
  type ClaimedImageCacheOperation,
  type ImageCacheExecutionPort,
  type LocalImageInspection,
} from "@hitchlet/images";
import type {
  DockerImageRelay,
  DockerImageTarget,
} from "./docker-image-relay.js";
import {
  DockerImages,
  dockerRepositoryName,
  sameDockerImageReference,
} from "./docker-images.js";
import { DockerRequestError } from "./docker-request-error.js";
import type { DockerEngineTransport } from "./docker-transport.js";

/** Exact Engine and authenticated transport selected for an image cache operation. */
export type DockerCacheRuntime = Readonly<{
  engineId: string;
  transport: DockerEngineTransport;
  environmentId: string;
  imageRelay?: DockerImageRelay;
}>;

export type {
  ImageCacheExecutionPort,
  LocalImageInspection,
} from "@hitchlet/images";
export type {
  DockerImageRelay,
  DockerImageTarget,
} from "./docker-image-relay.js";

type Json = Record<string, unknown>;
function record(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ImageCachePortError("provider_error", "Invalid Docker response");
  return value as Json;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function targetOf(op: ClaimedImageCacheOperation): DockerImageTarget {
  return {
    ref: op.artifactRef,
    digest: op.digest,
    architecture: op.architecture,
  };
}

function failCacheRequest(error: unknown): never {
  if (error instanceof ImageCachePortError) throw error;
  if (error instanceof DockerRequestError) {
    const { category, statusCode } = error.diagnostic;
    if (category === "configuration_mismatch")
      throw new ImageCachePortError(
        "artifact_verification_failed",
        error.message,
      );
    if (statusCode === undefined)
      throw new ImageCachePortError("engine_unavailable", error.message);
  }
  throw new ImageCachePortError(
    "provider_error",
    "Docker image operation failed",
  );
}

/** Docker adapter exposes only fixed image-cache operations. */
export class DockerImageCacheProvider implements ImageCacheExecutionPort {
  private readonly pulledReferences = new WeakMap<
    ClaimedImageCacheOperation,
    string
  >();

  constructor(
    private readonly resolveRuntime: (
      op: ClaimedImageCacheOperation,
    ) => Promise<DockerCacheRuntime>,
    private readonly timeoutMs = 15_000,
  ) {}

  async inspectLocal(
    op: ClaimedImageCacheOperation,
  ): Promise<LocalImageInspection> {
    const runtime = await this.runtime(op);
    await this.assertEngine(runtime, op.nativeEngineId);
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    const target = targetOf(op);
    const pulled = this.pulledReferences.get(op);
    const local = await (
      pulled
        ? images.inspectExact(target, pulled, this.timeoutMs)
        : images.inspect(target, this.timeoutMs, undefined, {
            allowRelay: op.attemptCount > 1 || op.kind === "image-cache.evict",
          })
    ).catch(failCacheRequest);
    if (!local) return { presence: "absent" };
    const size = local.details.Size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
      throw new ImageCachePortError(
        "artifact_verification_failed",
        "Local image size failed verification",
      );
    return {
      presence: "present",
      localRef: op.digest,
      imageId: local.id,
      sizeMiB: Math.ceil(size / (1024 * 1024)),
      architecture: op.architecture,
      os: "linux",
    };
  }

  async verifyRegistryManifest(op: ClaimedImageCacheOperation): Promise<void> {
    const runtime = await this.runtime(op);
    await this.assertEngine(runtime, op.nativeEngineId);
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    const target = targetOf(op);
    await images
      .withRegistry(
        target,
        () => AbortSignal.timeout(this.timeoutMs),
        (registry) => images.verify(target, registry, this.timeoutMs),
        { operationId: op.operationId, stage: "manifest" },
      )
      .catch(failCacheRequest);
  }

  async pullPinned(
    op: ClaimedImageCacheOperation,
    signal: AbortSignal,
  ): Promise<void> {
    const runtime = await this.runtime(op);
    await this.assertEngine(runtime, op.nativeEngineId);
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    const target = targetOf(op);
    this.pulledReferences.delete(op);
    const ref = await images
      .withRegistry(
        target,
        () => signal,
        async (registry) => {
          await images.pull(registry, { signal });
          return registry.ref;
        },
        { operationId: op.operationId, stage: "pull", signal },
      )
      .catch(failCacheRequest);
    await this.assertEngine(runtime, op.nativeEngineId);
    this.pulledReferences.set(op, ref);
  }

  async imageInUse(
    op: ClaimedImageCacheOperation,
    imageId: string,
  ): Promise<boolean> {
    const runtime = await this.runtime(op);
    await this.assertEngine(runtime, op.nativeEngineId);
    const value = await this.request(runtime, "GET", "containers/json?all=1");
    if (!Array.isArray(value))
      throw new ImageCachePortError(
        "provider_error",
        "Incomplete container inventory",
      );
    const containers = value.map((item) => {
      const container = record(item);
      const containerImageId = string(container.ImageID);
      if (!containerImageId)
        throw new ImageCachePortError(
          "provider_error",
          "Incomplete container inventory",
        );
      return containerImageId;
    });
    return containers.includes(imageId);
  }

  async removePinned(
    op: ClaimedImageCacheOperation,
    imageId: string,
  ): Promise<"image_in_use" | void> {
    const runtime = await this.runtime(op);
    await this.assertEngine(runtime, op.nativeEngineId);
    const target = targetOf(op);
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    const removable: string[] = [];
    // Docker can remove all names for this image in a repository on a digest delete.
    // Check both candidate repositories before issuing any native delete.
    for (const ref of images.references(target)) {
      const local = await images
        .inspectExact(target, ref, this.timeoutMs)
        .catch(failCacheRequest);
      if (!local) continue;
      if (local.id !== imageId)
        throw new ImageCachePortError(
          "artifact_verification_failed",
          "Local image differs from the identity authorized for deletion",
        );
      if (this.hasProtectedReference(ref, local.details.RepoTags))
        return "image_in_use";
      removable.push(ref);
    }
    for (const ref of removable) {
      await this.request(
        runtime,
        "DELETE",
        "images/" + dockerImageReferencePath(ref) + "?force=false&noprune=true",
      );
    }
    await this.assertEngine(runtime, op.nativeEngineId);
  }

  private hasProtectedReference(ref: string, names: unknown): boolean {
    const repository = dockerRepositoryName(ref);
    if (!repository || (names !== null && !Array.isArray(names)))
      throw new ImageCachePortError(
        "provider_error",
        "Incomplete Docker image name inventory",
      );
    if (names === null) return false;
    return names.some((name: unknown) => {
      const namedRepository =
        typeof name === "string" ? dockerRepositoryName(name) : undefined;
      if (typeof name !== "string" || !namedRepository)
        throw new ImageCachePortError(
          "provider_error",
          "Invalid Docker image name inventory",
        );
      if (namedRepository !== repository) return false;
      // Containerd reports digest-only names in RepoTags too. A name with a
      // tag is still a distinct reference even when it has a matching digest.
      const unpinned = name.split("@", 1)[0]!;
      const tagged = unpinned.lastIndexOf(":") > unpinned.lastIndexOf("/");
      return tagged || !sameDockerImageReference(ref, name);
    });
  }

  private async runtime(
    op: ClaimedImageCacheOperation,
  ): Promise<DockerCacheRuntime> {
    try {
      const runtime = await this.resolveRuntime(op);
      if (
        runtime.environmentId !== op.providerEndpointId ||
        runtime.engineId !== op.nativeEngineId
      )
        throw new Error();
      return runtime;
    } catch {
      throw new ImageCachePortError(
        "connection_revision_unavailable",
        "Frozen Docker connection revision could not be resolved",
      );
    }
  }

  private async assertEngine(
    runtime: DockerCacheRuntime,
    expectedId: string,
  ): Promise<void> {
    const info = record(await this.request(runtime, "GET", "info"));
    if (info.ID !== expectedId)
      throw new ImageCachePortError(
        "runtime_identity_mismatch",
        "Docker Engine identity changed",
      );
  }

  private async request(
    runtime: DockerCacheRuntime,
    method: "GET" | "DELETE",
    path: string,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await runtime.transport.send({
        method,
        path,
        headers: { Accept: "application/json" },
        timeoutMs: this.timeoutMs,
      });
    } catch {
      throw new ImageCachePortError(
        "engine_unavailable",
        "Docker image-cache request failed",
      );
    }
    if (
      method === "DELETE" &&
      (response.status === 404 || response.status === 204)
    ) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ImageCachePortError(
        "provider_error",
        "Docker request failed (" + response.status + ")",
      );
    }
    try {
      return await response.json();
    } catch {
      throw new ImageCachePortError(
        "provider_error",
        "Docker response was invalid",
      );
    }
  }
}
