import { createHash } from "node:crypto";
import { ArtifactTagSchema } from "@hitchlet/contracts";
import {
  ArtifactRegistryError,
  type OciRegistrySession,
} from "@hitchlet/oci-client";
import { z } from "zod";

export const archiveManifestMediaType = z.enum([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

export type ArchiveManifestMediaType = z.infer<typeof archiveManifestMediaType>;
const manifestLimit = 4 * 1024 * 1024;

/** Installs one bounded OCI manifest and proves both of its Registry references. */
export class RegistryManifestUpload {
  private readonly parts: Uint8Array<ArrayBuffer>[] = [];
  private offset = 0;
  private complete = false;
  private readonly pin: string;

  constructor(
    private readonly registry: OciRegistrySession,
    private readonly object: {
      readonly digest: string;
      readonly bytes: number;
    },
    private readonly mediaType: ArchiveManifestMediaType,
    pinTag: string,
  ) {
    this.pin = ArtifactTagSchema.parse(pinTag);
    if (
      object.bytes < 1 ||
      object.bytes > manifestLimit ||
      !this.pin.includes(object.digest.slice(7))
    )
      throw new ArtifactRegistryError("artifact_invalid");
  }

  get stored() {
    return this.complete;
  }

  async position(signal: AbortSignal): Promise<number> {
    if (!this.complete && (await this.exists(this.pin, signal))) {
      await this.confirm(signal);
    }
    return this.complete ? this.object.bytes : this.offset;
  }

  async append(
    data: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.complete || this.offset + data.byteLength > this.object.bytes)
      throw new ArtifactRegistryError("artifact_invalid");
    this.parts.push(data);
    this.offset += data.byteLength;
  }

  async finish(signal: AbortSignal): Promise<void> {
    const body = Buffer.concat(this.parts, this.offset);
    if (
      body.byteLength !== this.object.bytes ||
      hash(body) !== this.object.digest
    )
      throw new ArtifactRegistryError("artifact_invalid");
    // The digest pin is immutable once its exact contents are observable.
    if (!(await this.exists(this.pin, signal))) {
      const response = await this.registry.request(this.path(this.pin), {
        method: "PUT",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
        headers: { "Content-Type": this.mediaType },
        body,
      });
      await response.body?.cancel();
      if (response.status !== 201)
        throw new ArtifactRegistryError(
          response.status >= 500 ? "registry_unavailable" : "artifact_invalid",
        );
      const digest = response.headers.get("Docker-Content-Digest");
      if (digest !== null && digest !== this.object.digest)
        throw new ArtifactRegistryError("artifact_invalid");
      if (!(await this.exists(this.pin, signal)))
        throw new ArtifactRegistryError("registry_unavailable");
    }
    await this.confirm(signal);
  }

  async cancel(): Promise<void> {
    this.parts.length = 0;
  }

  private async confirm(signal: AbortSignal) {
    if (!(await this.exists(this.object.digest, signal)))
      throw new ArtifactRegistryError("registry_unavailable");
    this.complete = true;
    this.parts.length = 0;
  }

  private path(ref: string) {
    return this.registry.path(`/manifests/${ref}`);
  }

  private async exists(ref: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const response = await this.registry.request(this.path(ref), {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      headers: { Accept: archiveManifestMediaType.options.join(", ") },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 404) return false;
      throw new ArtifactRegistryError(
        response.status >= 500 ? "registry_unavailable" : "artifact_invalid",
      );
    }
    const type = response.headers.get("Content-Type")?.split(";")[0];
    const digest = response.headers.get("Docker-Content-Digest");
    if (
      type !== this.mediaType ||
      (digest !== null && digest !== this.object.digest) ||
      !response.body
    ) {
      await response.body?.cancel();
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const content = createHash("sha256");
    const reader = response.body.getReader();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > this.object.bytes)
          throw new ArtifactRegistryError("artifact_invalid");
        content.update(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (
      bytes !== this.object.bytes ||
      "sha256:" + content.digest("hex") !== this.object.digest
    )
      throw new ArtifactRegistryError("artifact_invalid");
    return true;
  }
}

function hash(data: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(data).digest("hex");
}
