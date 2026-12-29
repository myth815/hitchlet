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
import { DockerImages } from "./docker-images.js";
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
    const local = await images
      .inspect(targetOf(op), this.timeoutMs)
      .catch(failCacheRequest);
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
    await images
      .withRegistry(
        target,
        () => signal,
        (registry) => images.pull(registry, { signal }),
      )
      .catch(failCacheRequest);
    await this.assertEngine(runtime, op.nativeEngineId);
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

  async removePinned(op: ClaimedImageCacheOperation): Promise<void> {
    const runtime = await this.runtime(op);
    await this.assertEngine(runtime, op.nativeEngineId);
    const target = targetOf(op);
    const images = new DockerImages(runtime.transport, runtime.imageRelay);
    const refs = images.references(target);
    let removable = refs;
    if (refs.length > 1) {
      const present: string[] = [];
      // The cache worker checked the image ID for container use. Both aliases must
      // refer to that same local image before deleting either of them.
      let expectedId = op.deleteImageId;
      for (const ref of refs) {
        const local = await images
          .inspectExact(target, ref, this.timeoutMs)
          .catch(failCacheRequest);
        if (!local) continue;
        if (expectedId !== null && expectedId !== local.id)
          throw new ImageCachePortError(
            "artifact_verification_failed",
            "Docker image aliases disagree about the local image identity",
          );
        expectedId = local.id;
        present.push(ref);
      }
      removable = present;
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
