import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, link, lstat, readFile, realpath, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import {
  ArtifactRegistryCredentialSchema,
  OciDigestSchema,
  SaveArtifactSourceSchema,
  ToolPackDeclarationSchema,
  ToolPackOciSourceSchema,
  type ToolPackOciSource,
} from "@hitchlet/contracts";
import { z } from "zod";
import { boundedCommandSignal } from "./command-exec.js";

export const toolRegistrySchema = z
  .object({
    origin: SaveArtifactSourceSchema.shape.origin,
    credentialsFile: z.string().startsWith("/").optional(),
    releases: z.record(OciDigestSchema, ToolPackOciSourceSchema),
  })
  .strict();

const descriptorSchema = z.object({
  mediaType: z.string(),
  digest: OciDigestSchema,
  size: z
    .number()
    .int()
    .nonnegative()
    .max(1024 ** 4),
  annotations: z.record(z.string(), z.string()).optional(),
});

const toolManifestSchema = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal("application/vnd.oci.image.manifest.v1+json"),
  artifactType: z.literal("application/vnd.hitchlet.toolpack.v1"),
  layers: z.array(descriptorSchema).max(16),
});

async function readSmall(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) throw new Error("Registry returned no content");
  for await (const block of response.body) {
    size += block.byteLength;
    if (size > 256 * 1024)
      throw new Error("Registry metadata exceeds its limit");
    chunks.push(block);
  }
  return Buffer.concat(chunks);
}

function verifyBytes(bytes: Buffer, digest: string): void {
  if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Registry content does not match its pinned digest");
}

/** Downloads only administrator-approved Linux tool disks by immutable OCI digest. */
export class ToolRegistry {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly config: z.infer<typeof toolRegistrySchema>,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  download(
    digest: string,
    destination: string,
    source?: ToolPackOciSource,
  ): Promise<void> {
    const key = JSON.stringify([
      destination,
      source?.repository,
      source?.manifestDigest,
    ]);
    const active = this.pending.get(key);
    if (active) return active;
    const download = this.pull(digest, destination, source).finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, download);
    return download;
  }

  async declaration(digest: string, source: ToolPackOciSource) {
    const request = await this.releaseRequests(source);
    const release = await this.readRelease(
      digest,
      source.manifestDigest,
      request.fetchBlob,
    );
    return release.declaration;
  }

  private async releaseRequests(source: ToolPackOciSource) {
    const headers: Record<string, string> = {};
    if (this.config.credentialsFile) {
      const path = this.config.credentialsFile;
      const file = await lstat(path);
      if (
        !file.isFile() ||
        file.uid !== 0 ||
        (file.mode & 0o077) !== 0 ||
        file.size > 8192 ||
        (await realpath(path)) !== path
      )
        throw new Error(
          "Registry credential file must be private and root-owned",
        );
      const credential = ArtifactRegistryCredentialSchema.parse(
        JSON.parse(await readFile(path, "utf8")),
      );
      headers.Authorization =
        "Basic " +
        Buffer.from(credential.username + ":" + credential.password).toString(
          "base64",
        );
    }
    const signal = boundedCommandSignal(25_000);
    const fetchBlob = (name: string, accept?: string) =>
      this.request(source.repository, name, headers, signal, accept);
    return { fetchBlob, signal };
  }

  private async readRelease(
    digest: string,
    manifestDigest: string,
    fetchBlob: (name: string, accept?: string) => Promise<Response>,
  ) {
    const architecture =
      process.arch === "arm64"
        ? "arm64"
        : process.arch === "x64"
          ? "amd64"
          : undefined;
    if (!architecture) throw new Error("Unsupported Linux tool architecture");
    const manifest = await readSmall(
      await fetchBlob(
        "manifests/" + manifestDigest,
        "application/vnd.oci.image.manifest.v1+json",
      ),
    );
    verifyBytes(manifest, manifestDigest);
    const { layers } = toolManifestSchema.parse(
      JSON.parse(manifest.toString("utf8")),
    );
    const metadata = layers.find(
      (layer) =>
        layer.mediaType === "application/json" &&
        layer.annotations?.["org.opencontainers.image.title"] ===
          "manifest.json",
    );
    const disk = layers.find(
      (layer) =>
        layer.mediaType === "application/vnd.hitchlet.disk.ext4" &&
        layer.digest === digest &&
        layer.size > 0,
    );
    if (!disk || !metadata)
      throw new Error(
        "Registry tool release is missing its declared ext4 disk",
      );
    const document = await readSmall(
      await fetchBlob("blobs/" + metadata.digest),
    );
    verifyBytes(document, metadata.digest);
    if (document.byteLength !== metadata.size)
      throw new Error("Registry tool declaration has an unexpected size");
    const declaration = ToolPackDeclarationSchema.parse(
      JSON.parse(document.toString("utf8")),
    );
    if (
      declaration.architecture !== architecture ||
      (declaration.os ?? "linux") !== "linux"
    )
      throw new Error(
        "Registry tool release does not match the Runtime platform",
      );
    return { declaration, diskSize: disk.size };
  }

  private async pull(
    digest: string,
    destination: string,
    pinned?: ToolPackOciSource,
  ): Promise<void> {
    const source =
      pinned ??
      (Object.hasOwn(this.config.releases, digest)
        ? this.config.releases[digest]
        : undefined);
    if (!source)
      throw new Error("The approved tool disk has no Registry release");
    const { fetchBlob, signal } = await this.releaseRequests(source);
    const { diskSize } = await this.readRelease(
      digest,
      source.manifestDigest,
      fetchBlob,
    );
    const temporary = destination + "." + randomUUID();
    try {
      const blob = await fetchBlob("blobs/" + digest);
      if (!blob.body) throw new Error("Registry returned no tool disk");
      const hash = createHash("sha256");
      let bytes = 0;
      await pipeline(
        blob.body,
        async function* (input: AsyncIterable<Uint8Array>) {
          for await (const chunk of input) {
            bytes += chunk.byteLength;
            if (bytes > diskSize)
              throw new Error("Registry tool disk exceeds its declared size");
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
        { signal },
      );
      if (bytes !== diskSize || "sha256:" + hash.digest("hex") !== digest)
        throw new Error(
          "Registry tool disk does not match its declared content",
        );
      await chmod(temporary, 0o444);
      await link(temporary, destination).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        },
      );
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async request(
    repository: string,
    name: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    accept?: string,
  ): Promise<Response> {
    const response = await this.fetcher(
      this.config.origin + "/v2/" + repository + "/" + name,
      {
        headers: accept ? { ...headers, Accept: accept } : headers,
        redirect: "error",
        signal,
      },
    ).catch(() => {
      throw new Error("The approved Registry could not be reached");
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("Registry rejected the approved tool pull");
    }
    return response;
  }
}
