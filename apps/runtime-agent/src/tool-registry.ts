import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  chmod,
  link,
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  ArtifactRegistryCredentialSchema,
  OciDigestSchema,
  SaveArtifactSourceSchema,
  ToolPackDeclarationSchema,
  ToolPackOciSourceSchema,
  type ToolPackOciSource,
  type ArtifactRegistryCredential,
} from "@hitchlet/contracts";
import {
  ArtifactRegistryError,
  OciRegistrySession,
} from "@hitchlet/oci-client";
import { z } from "zod";
import { currentCommandSignal } from "./command-exec.js";
import { isMissingToolCachePath } from "./tool-cache.js";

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
  size: z.number().int().nonnegative().safe(),
  annotations: z.record(z.string(), z.string()).optional(),
});

const toolManifestSchema = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal("application/vnd.oci.image.manifest.v1+json"),
  artifactType: z.literal("application/vnd.hitchlet.toolpack.v1"),
  layers: z.array(descriptorSchema).max(16),
});
const metadataLimit = 256 * 1024;
const cachedReleaseSchema = z.tuple([z.base64(), z.base64()]);

async function readSmall(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!response.body) throw new Error("Registry returned no content");
  for await (const block of response.body) {
    size += block.byteLength;
    if (size > metadataLimit)
      throw new Error("Registry metadata exceeds its limit");
    chunks.push(block);
  }
  return Buffer.concat(chunks);
}

function verifyBytes(bytes: Buffer, digest: string): void {
  if ("sha256:" + createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Registry content does not match its pinned digest");
}

/** Resolves pinned tool releases and streams verified disk bytes into the host cache. */
export class ToolRegistry {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly config: z.infer<typeof toolRegistrySchema>,
    private readonly fetcher: typeof fetch = fetch,
    private readonly sourceCredential?: ArtifactRegistryCredential,
    private readonly platform: "linux" | "windows" = "linux",
  ) {}

  download(
    digest: string,
    destination: string,
    source?: ToolPackOciSource,
    directory?: string,
  ): Promise<void> {
    const key = JSON.stringify([
      destination,
      source?.repository,
      source?.manifestDigest,
    ]);
    const active = this.pending.get(key);
    if (active) return active;
    const download = this.pull(digest, destination, source, directory).finally(
      () => {
        this.pending.delete(key);
      },
    );
    this.pending.set(key, download);
    return download;
  }

  async declaration(
    digest: string,
    source: ToolPackOciSource,
    directory?: string,
  ) {
    const release = await this.readRelease(
      digest,
      source,
      directory,
      async () => (await this.releaseRequests(source)).fetchBlob,
    );
    return release.declaration;
  }

  async resolveDisk(source: ToolPackOciSource, directory: string) {
    return this.readRelease(
      undefined,
      source,
      directory,
      async () => (await this.releaseRequests(source)).fetchBlob,
    );
  }

  private async releaseRequests(source: ToolPackOciSource) {
    let credential = this.sourceCredential;
    if (!credential && this.config.credentialsFile) {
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
      credential = ArtifactRegistryCredentialSchema.parse(
        JSON.parse(await readFile(path, "utf8")),
      );
    }
    const session = new OciRegistrySession(
      this.config.origin,
      source.repository,
      credential,
      this.fetcher,
    );
    const signal = currentCommandSignal();
    const fetchBlob = (name: string, accept?: string) =>
      this.request(session, name, signal, accept);
    return { fetchBlob, signal };
  }

  private async readRelease(
    digest: string | undefined,
    source: ToolPackOciSource,
    directory: string | undefined,
    request: () => Promise<
      (name: string, accept?: string) => Promise<Response>
    >,
  ) {
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          this.config.origin,
          source.repository,
          source.manifestDigest,
        ]),
      )
      .digest("hex");
    const cache = directory && join(directory, key + ".json");
    if (cache) {
      const file = await lstat(cache).catch((error: unknown) => {
        if (!isMissingToolCachePath(error)) throw error;
        return undefined;
      });
      if (file?.isFile() && file.size <= 3 * metadataLimit) {
        const contents = await readFile(cache, "utf8");
        try {
          const [manifest, declaration] = cachedReleaseSchema.parse(
            JSON.parse(contents),
          );
          return await this.validateRelease(
            digest,
            source.manifestDigest,
            Buffer.from(manifest, "base64"),
            async () => Buffer.from(declaration, "base64"),
          );
        } catch {
          // A corrupted entry is replaced only by a fresh, validated Registry response.
        }
      }
    }

    const fetchBlob = await request();
    const manifest = await readSmall(
      await fetchBlob(
        "manifests/" + source.manifestDigest,
        "application/vnd.oci.image.manifest.v1+json",
      ),
    );
    let document: Buffer | undefined;
    const release = await this.validateRelease(
      digest,
      source.manifestDigest,
      manifest,
      async (hash) => {
        document = await readSmall(await fetchBlob("blobs/" + hash));
        return document;
      },
    );
    if (cache && document) {
      const temporary = cache + "." + randomUUID();
      try {
        await writeFile(
          temporary,
          JSON.stringify([
            manifest.toString("base64"),
            document.toString("base64"),
          ]),
          { flag: "wx", mode: 0o600 },
        );
        await rename(temporary, cache);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    return release;
  }

  private async validateRelease(
    digest: string | undefined,
    manifestDigest: string,
    manifest: Buffer,
    readDocument: (digest: string) => Promise<Buffer>,
  ) {
    const architecture =
      this.platform === "windows"
        ? "amd64"
        : process.arch === "arm64"
          ? "arm64"
          : process.arch === "x64"
            ? "amd64"
            : undefined;
    if (!architecture) throw new Error("Unsupported Linux tool architecture");
    if (manifest.length > metadataLimit)
      throw new Error("Registry metadata exceeds its limit");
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
    const disks = layers.filter(
      (layer) =>
        layer.mediaType ===
          (this.platform === "windows"
            ? "application/vnd.hitchlet.disk.vhdx"
            : "application/vnd.hitchlet.disk.ext4") &&
        (!digest || layer.digest === digest) &&
        layer.size > 0,
    );
    const disk = disks.length === 1 ? disks[0] : undefined;
    if (!disk || !metadata)
      throw new Error(
        "Registry tool release is missing its declared " +
          (this.platform === "windows" ? "VHDX" : "ext4") +
          " disk",
      );
    if (this.platform === "linux" && disk.size > 1024 ** 4)
      throw Error("Linux disk exceeds the supported size");
    const document = await readDocument(metadata.digest);
    if (document.length > metadataLimit)
      throw new Error("Registry metadata exceeds its limit");
    verifyBytes(document, metadata.digest);
    if (document.byteLength !== metadata.size)
      throw new Error("Registry tool declaration has an unexpected size");
    const declaration = ToolPackDeclarationSchema.parse(
      JSON.parse(document.toString("utf8")),
    );
    if (
      declaration.architecture !== architecture ||
      (declaration.os ?? "linux") !== this.platform
    )
      throw new Error(
        "Registry tool release does not match the Runtime platform",
      );
    return { declaration, digest: disk.digest, diskSize: disk.size };
  }

  private async pull(
    digest: string,
    destination: string,
    pinned?: ToolPackOciSource,
    directory?: string,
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
      source,
      directory,
      async () => fetchBlob,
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
      if (this.platform === "windows") {
        // The caller owns a private staging directory. Publish it after sealing.
        await rename(temporary, destination);
        return;
      }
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
    session: OciRegistrySession,
    name: string,
    signal: AbortSignal | undefined,
    accept?: string,
  ): Promise<Response> {
    const response = await session
      .request(session.path("/" + name), {
        ...(accept ? { headers: { Accept: accept } } : {}),
        // Windows artifact registries commonly redirect signed blob reads to object storage.
        redirect:
          this.platform === "windows" && name.startsWith("blobs/")
            ? "follow"
            : "error",
        signal: signal ?? null,
      })
      .catch((error: unknown) => {
        if (
          error instanceof ArtifactRegistryError &&
          error.reason === "registry_auth_required"
        )
          throw new Error("Registry rejected the tool pull credential");
        throw new Error("The approved Registry could not be reached");
      });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("Registry rejected the approved tool pull");
    }
    return response;
  }
}
