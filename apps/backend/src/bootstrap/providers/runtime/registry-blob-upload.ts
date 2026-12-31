import { createHash } from "node:crypto";
import {
  ArtifactRegistryError,
  OciRegistrySession,
} from "@hitchlet/oci-client";

export const archiveChunkBytes = 4 * 1024 * 1024;

/** Controller-side Distribution upload for one immutable blob. */
export class RegistryBlobUpload {
  private location: URL | undefined;
  private hash = createHash("sha256");
  private offset = 0;
  private pending: Uint8Array<ArrayBuffer> | undefined;
  private committing = false;
  private rejected = false;
  private minChunk = 0;
  private complete = false;

  constructor(
    private readonly registry: OciRegistrySession,
    private readonly origin: string,
    private readonly blob: { readonly digest: string; readonly bytes: number },
  ) {}

  get stored(): boolean {
    return this.complete;
  }

  async position(signal: AbortSignal): Promise<number> {
    if (this.rejected) throw new ArtifactRegistryError("artifact_invalid");
    if (this.complete) return this.blob.bytes;
    if ((!this.location || this.committing) && (await this.exists(signal))) {
      this.markStored();
      return this.blob.bytes;
    }
    if (this.location) await this.reconcile(this.location, signal);
    if (!this.location) await this.start(signal);
    return this.offset;
  }

  async append(data: Uint8Array<ArrayBuffer>, signal: AbortSignal) {
    const location = this.location;
    const end = this.offset + data.length;
    if (
      !location ||
      this.pending ||
      this.committing ||
      end > this.blob.bytes ||
      (end < this.blob.bytes && data.length < this.minChunk)
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    // Keep the one unconfirmed chunk until the Registry proves its offset.
    this.pending = data;
    const response = await this.request(location, signal, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(data.length),
        "Content-Range": `${this.offset}-${end - 1}`,
      },
      body: data,
    });
    if (response.status === 416)
      throw new ArtifactRegistryError("registry_unavailable");
    requireStatus(response, 202);
    if (rangeEnd(response) !== end - 1)
      throw new ArtifactRegistryError("registry_unavailable");
    this.location = this.uploadLocation(response, location);
    this.confirm(end);
  }

  async finish(signal: AbortSignal) {
    const location = this.location;
    if (!location || this.pending || this.offset !== this.blob.bytes)
      throw new ArtifactRegistryError("artifact_invalid");
    if ("sha256:" + this.hash.copy().digest("hex") !== this.blob.digest) {
      this.rejected = true;
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const target = new URL(location);
    target.searchParams.set("digest", this.blob.digest);
    this.committing = true;
    const response = await this.request(target, signal, {
      method: "PUT",
      headers: { "Content-Length": "0" },
    });
    // A missing session can also mean the previous PUT completed.
    if (response.status === 404 || response.status === 416)
      throw new ArtifactRegistryError("registry_unavailable");
    requireStatus(response, 201);
    const digest = response.headers.get("Docker-Content-Digest");
    if (digest !== null && digest !== this.blob.digest)
      throw new ArtifactRegistryError("artifact_invalid");
    if (!(await this.exists(signal)))
      throw new ArtifactRegistryError("registry_unavailable");
    this.markStored();
  }

  /** Discards only the unfinished upload session. Committed blobs are immutable. */
  async cancel(signal: AbortSignal) {
    if (!this.location) return;
    const response = await this.request(this.location, signal, {
      method: "GET",
    });
    if (response.status === 404) return;
    requireStatus(response, 204);
    await this.deleteUpload(
      this.uploadLocation(response, this.location),
      signal,
    );
  }

  private async start(signal: AbortSignal) {
    const response = await this.request(
      this.registry.path("/blobs/uploads/"),
      signal,
      {
        method: "POST",
        headers: { "Content-Length": "0" },
      },
    );
    requireStatus(response, 202);
    this.location = this.uploadLocation(response);
    this.minChunk = Number(response.headers.get("OCI-Chunk-Min-Length") ?? 0);
    if (
      !Number.isSafeInteger(this.minChunk) ||
      this.minChunk < 0 ||
      (this.minChunk > archiveChunkBytes && this.blob.bytes > archiveChunkBytes)
    ) {
      this.rejected = true;
      throw new ArtifactRegistryError("artifact_unsupported");
    }
  }

  private async reconcile(location: URL, signal: AbortSignal) {
    const response = await this.request(location, signal, { method: "GET" });
    if (response.status === 404) {
      this.reset();
      return;
    }
    requireStatus(response, 204);
    this.location = this.uploadLocation(response, location);
    const end = rangeEnd(response);
    // Distribution can report 0-0 for both an empty session and one byte.
    // After an uncertain first PATCH, retire that session if those states
    // cannot be distinguished. No confirmed prefix is lost in this case.
    if (end === 0 && this.offset === 0 && this.pending) {
      await this.deleteUpload(this.location, signal);
      this.reset();
      return;
    }
    const confirmed = end === 0 && this.offset === 0 ? 0 : end + 1;
    if (
      confirmed < this.offset ||
      confirmed > this.offset + (this.pending?.length ?? 0)
    )
      throw new ArtifactRegistryError("artifact_invalid");
    this.confirm(confirmed);
    this.committing = false;
  }

  private confirm(offset: number) {
    if (this.pending)
      this.hash.update(this.pending.subarray(0, offset - this.offset));
    this.offset = offset;
    this.pending = undefined;
  }

  private reset() {
    this.location = undefined;
    this.hash = createHash("sha256");
    this.offset = 0;
    this.pending = undefined;
    this.committing = false;
  }

  private markStored() {
    this.complete = true;
    this.location = undefined;
    this.pending = undefined;
  }

  private async exists(signal: AbortSignal) {
    const response = await this.request(
      this.registry.path("/blobs/" + this.blob.digest),
      signal,
      {
        method: "HEAD",
      },
    );
    if (response.status === 404) return false;
    requireStatus(response, 200);
    const digest = response.headers.get("Docker-Content-Digest");
    if (
      response.headers.get("Content-Length") !== String(this.blob.bytes) ||
      (digest !== null && digest !== this.blob.digest)
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    return true;
  }

  private async deleteUpload(location: URL, signal: AbortSignal) {
    const response = await this.request(location, signal, { method: "DELETE" });
    if (response.status !== 404) requireStatus(response, 204);
  }

  private uploadLocation(response: Response, previous?: URL): URL {
    const value = response.headers.get("Location");
    if (!value) throw new ArtifactRegistryError("artifact_invalid");
    let location: URL;
    try {
      location = new URL(value, previous ?? this.origin);
    } catch {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const prefix = this.registry.path("/blobs/uploads/");
    if (
      location.origin !== this.origin ||
      location.username ||
      location.password ||
      location.hash ||
      !location.pathname.startsWith(prefix) ||
      !/^[a-z0-9._~-]+$/iu.test(location.pathname.slice(prefix.length)) ||
      (previous && location.pathname !== previous.pathname)
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    return location;
  }

  private async request(
    target: string | URL,
    signal: AbortSignal,
    init: RequestInit,
  ) {
    signal.throwIfAborted();
    const response = await this.registry.request(target, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    });
    await response.body?.cancel();
    signal.throwIfAborted();
    return response;
  }
}

function rangeEnd(response: Response): number {
  const match = /^(?:bytes=)?0-(\d+)$/u.exec(
    response.headers.get("Range") ?? "",
  );
  const end = Number(match?.[1]);
  if (!Number.isSafeInteger(end) || end === Number.MAX_SAFE_INTEGER)
    throw new ArtifactRegistryError("artifact_invalid");
  return end;
}

function requireStatus(response: Response, status: number) {
  if (response.status === status) return;
  throw new ArtifactRegistryError(
    response.status === 401 || response.status === 403
      ? "registry_auth_required"
      : "registry_unavailable",
  );
}
