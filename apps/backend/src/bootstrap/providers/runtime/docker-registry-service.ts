import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Duplex, Readable, Transform } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import {
  ArtifactRepositorySchema,
  OciDigestSchema,
  type ArtifactRegistryCredential,
} from "@hitchlet/contracts";
import {
  ArtifactRegistryError,
  OciRegistrySession,
} from "@hitchlet/oci-client";
import { z } from "zod";

const manifestTypes = [
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
] as const;
const manifestMediaType = z.enum(manifestTypes);
const manifestLimit = 16 * 1024 * 1024;

const descriptor = z.object({
  digest: OciDigestSchema,
  size: z.number().int().safe().nonnegative(),
});
const image = z.object({
  schemaVersion: z.literal(2),
  mediaType: manifestMediaType.optional(),
  config: descriptor.optional(),
  layers: z.array(descriptor).optional(),
  manifests: z
    .array(
      descriptor.extend({
        platform: z
          .object({ os: z.string(), architecture: z.string() })
          .optional(),
      }),
    )
    .optional(),
});

type Source = {
  origin: string;
  repository: string;
  digest: string;
  localRepository: string;
  architecture: string;
  credential?: ArtifactRegistryCredential;
  localCredential?: ArtifactRegistryCredential;
};
type Manifest = { bytes: Buffer; mediaType: string };

class RegistryResponseError extends Error {
  constructor(
    readonly status: number,
    readonly resource: "manifests" | "blobs",
    readonly headers?: Headers,
  ) {
    super("Registry request failed");
  }
}

/** Serves one pinned Distribution repository using only its operation's Relay streams. */
export function createDockerRegistryService(
  input: Source,
  operation: AbortSignal,
) {
  const registry = new OciRegistrySession(
    new URL(input.origin).origin,
    ArtifactRepositorySchema.parse(input.repository),
    input.credential,
    download,
  );
  const route =
    "/v2/" + ArtifactRepositorySchema.parse(input.localRepository) + "/";
  const manifests = new Map<string, number | undefined>([
    [OciDigestSchema.parse(input.digest), undefined],
  ]);
  const verified = new Map<string, Manifest>();
  const blobs = new Map<string, number>();
  const credential = input.localCredential;
  const local = credential
    ? Buffer.from(
        "Basic " +
          Buffer.from(credential.username + ":" + credential.password).toString(
            "base64",
          ),
      )
    : undefined;
  const server = createServer((request, response) => {
    const closed = new AbortController();
    response.once("close", () => {
      if (!response.writableFinished) closed.abort();
    });
    const signal = AbortSignal.any([operation, closed.signal]);
    response.setHeader("Connection", "close");
    response.setHeader("Docker-Distribution-API-Version", "registry/2.0");
    void read(request, response, signal).catch((error: unknown) => {
      if (signal.aborted || response.headersSent) {
        response.destroy();
        return;
      }
      if (error instanceof RegistryResponseError) {
        registryError(response, error.status, error.resource, error.headers);
      } else if (error instanceof ArtifactRegistryError) {
        if (error.reason === "registry_auth_required")
          registryError(response, 401);
        else registryError(response, 502);
      } else {
        registryError(response, 502);
      }
    });
  });

  // No HTTP socket is published. Node's HTTP parser reads each authenticated
  // Relay stream as a connection and closes it when this exchange is complete.
  return {
    async serve(stream: Duplex, signal: AbortSignal): Promise<void> {
      const lifetime = AbortSignal.any([operation, signal]);
      lifetime.throwIfAborted();
      const close = () => stream.destroy();
      lifetime.addEventListener("abort", close, { once: true });
      try {
        const done = finished(stream, { cleanup: true });
        server.emit("connection", stream);
        await done;
      } finally {
        lifetime.removeEventListener("abort", close);
      }
    },
  };

  async function read(
    request: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<void> {
    if (local && !matchesAuthorization(request.headers.authorization, local)) {
      response.setHeader("WWW-Authenticate", 'Basic realm="Hitchlet"');
      registryError(response, 401);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      registryError(response, 405);
      return;
    }
    const url = request.url ?? "";
    if (url === "/v2/") {
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
      return;
    }
    if (!url.startsWith(route)) {
      registryError(response, 404);
      return;
    }
    const match = /^(manifests|blobs)\/(sha256:[a-f0-9]{64})$/u.exec(
      url.slice(route.length),
    );
    const digest = match?.[2];
    if (match?.[1] === "manifests" && digest && manifests.has(digest)) {
      const manifest = await loadManifest(
        digest,
        request.headers.accept,
        signal,
      );
      response.setHeader("Content-Type", manifest.mediaType);
      response.setHeader("Content-Length", manifest.bytes.byteLength);
      response.setHeader("Docker-Content-Digest", digest);
      response.end(request.method === "HEAD" ? undefined : manifest.bytes);
      return;
    }
    const size =
      digest && match?.[1] === "blobs" ? blobs.get(digest) : undefined;
    if (digest && size !== undefined) {
      await relayBlob(registry, digest, size, request, response, signal);
      return;
    }
    registryError(
      response,
      404,
      match?.[1] === "manifests" ? "manifests" : "blobs",
    );
  }

  async function loadManifest(
    digest: string,
    accept: string | undefined,
    signal: AbortSignal,
  ): Promise<Manifest> {
    const known = verified.get(digest);
    if (known) return known;
    const upstream = await registry.request(
      registry.path("/manifests/" + digest),
      {
        headers: { Accept: accept ?? manifestTypes.join(", ") },
        signal,
      },
    );
    await requireStatus(upstream, "manifests", [200]);
    const bytes = await readManifest(upstream, manifests.get(digest));
    if (
      "sha256:" + createHash("sha256").update(bytes).digest("hex") !==
      digest
    ) {
      throw new ArtifactRegistryError("artifact_invalid");
    }
    const declaration: unknown = JSON.parse(bytes.toString("utf8"));
    const parsed = image.parse(declaration);
    const mediaType =
      parsed.mediaType ??
      manifestMediaType.parse(
        upstream.headers.get("Content-Type")?.split(";")[0]?.trim(),
      );
    if (mediaType === manifestTypes[1] || mediaType === manifestTypes[3]) {
      if (!parsed.manifests)
        throw new ArtifactRegistryError("artifact_invalid");
      for (const child of parsed.manifests) {
        if (
          !child.platform ||
          (child.platform.os === "linux" &&
            child.platform.architecture === input.architecture)
        ) {
          manifests.set(child.digest, child.size);
        }
      }
    } else {
      if (!parsed.config || !parsed.layers)
        throw new ArtifactRegistryError("artifact_invalid");
      for (const item of [parsed.config, ...parsed.layers]) {
        blobs.set(item.digest, item.size);
      }
    }
    const result = { bytes, mediaType };
    verified.set(digest, result);
    return result;
  }
}

function matchesAuthorization(
  value: string | undefined,
  expected: Buffer,
): boolean {
  if (!value || !/^Basic /iu.test(value)) return false;
  const supplied = Buffer.from("Basic " + value.slice(6));
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}

/** Follows an authenticated source's redirects without sending secrets to a new origin. */
async function download(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  if (init?.redirect === "error") return fetch(input, init);
  let url = new URL(
    typeof input === "string" || input instanceof URL ? input : input.url,
  );
  const headers = new Headers(init?.headers);
  headers.set("Accept-Encoding", "identity");
  for (let redirects = 0; redirects <= 10; redirects++) {
    const response = await fetch(url, { ...init, headers, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("Location");
    await response.body?.cancel();
    if (!location) break;
    const target = new URL(location, url);
    if (
      target.username ||
      target.password ||
      (target.origin !== url.origin && target.protocol !== "https:")
    )
      break;
    if (target.origin !== url.origin) {
      headers.delete("Authorization");
      headers.delete("Cookie");
    }
    url = target;
  }
  throw new ArtifactRegistryError("registry_unavailable");
}

async function requireStatus(
  response: Response,
  resource: "manifests" | "blobs",
  expected: readonly number[],
): Promise<void> {
  if (expected.includes(response.status)) return;
  await response.body?.cancel();
  throw new RegistryResponseError(
    response.status >= 400 ? response.status : 502,
    resource,
    response.headers,
  );
}

async function readManifest(
  response: Response,
  exact: number | undefined,
): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new ArtifactRegistryError("artifact_invalid");
  const limit = Math.min(exact ?? manifestLimit, manifestLimit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new ArtifactRegistryError("artifact_invalid");
      }
      chunks.push(value);
    }
    if (exact !== undefined && exact !== size)
      throw new ArtifactRegistryError("artifact_invalid");
    return Buffer.concat(chunks, size);
  } finally {
    reader.releaseLock();
  }
}

async function relayBlob(
  registry: OciRegistrySession,
  digest: string,
  size: number,
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const headers = new Headers();
  for (const name of [
    "accept",
    "range",
    "if-range",
    "if-none-match",
    "if-modified-since",
  ] as const) {
    const value = request.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  const upstream = await registry.request(registry.path("/blobs/" + digest), {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers,
    signal,
  });
  await requireStatus(upstream, "blobs", [200, 206, 304]);
  const encoding = upstream.headers.get("Content-Encoding");
  const raw = !encoding || encoding.toLowerCase() === "identity";
  const length = upstream.headers.get("Content-Length");
  const claimed = upstream.headers.get("Docker-Content-Digest");
  if (
    (claimed && claimed !== digest) ||
    (raw &&
      upstream.status === 200 &&
      length !== null &&
      length !== String(size)) ||
    (upstream.status === 206 && !raw)
  ) {
    await upstream.body?.cancel();
    throw new ArtifactRegistryError("artifact_invalid");
  }
  response.statusCode = upstream.status;
  for (const name of [
    "content-type",
    "content-range",
    "accept-ranges",
    "etag",
    "last-modified",
  ] as const) {
    const value = upstream.headers.get(name);
    if (value && (name !== "etag" || raw)) response.setHeader(name, value);
  }
  response.setHeader("Docker-Content-Digest", digest);
  if (upstream.status === 200) response.setHeader("Content-Length", size);
  if (upstream.status === 206 && length)
    response.setHeader("Content-Length", length);
  if (request.method === "HEAD" || upstream.status === 304) {
    await upstream.body?.cancel();
    response.end();
    return;
  }
  if (!upstream.body) throw new ArtifactRegistryError("artifact_invalid");
  const body = Readable.fromWeb(upstream.body as ReadableStream<Uint8Array>);
  if (upstream.status === 206) {
    await pipeline(body, response, { signal });
    return;
  }
  let bytes = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > size) callback(new ArtifactRegistryError("artifact_invalid"));
      else callback(null, chunk);
    },
    flush(callback) {
      callback(
        bytes === size
          ? undefined
          : new ArtifactRegistryError("artifact_invalid"),
      );
    },
  });
  await pipeline(body, count, response, { signal });
}

function registryError(
  response: ServerResponse,
  status: number,
  resource?: "manifests" | "blobs",
  headers?: Headers,
): void {
  const code =
    status === 401
      ? "UNAUTHORIZED"
      : status === 403
        ? "DENIED"
        : status === 404
          ? resource === "manifests"
            ? "MANIFEST_UNKNOWN"
            : "BLOB_UNKNOWN"
          : status === 429
            ? "TOOMANYREQUESTS"
            : status === 405
              ? "UNSUPPORTED"
              : "UNKNOWN";
  const range = status === 416 ? headers?.get("Content-Range") : null;
  if (range) response.setHeader("Content-Range", range);
  const retry = headers?.get("Retry-After");
  if (retry) response.setHeader("Retry-After", retry);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      errors: [{ code, message: code.toLowerCase().replaceAll("_", " ") }],
    }),
  );
}
