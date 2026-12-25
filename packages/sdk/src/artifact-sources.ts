import {
  ArtifactSourceCatalogueSchema,
  ArtifactSourceDisplayCatalogueSchema,
  ArtifactSourceCheckSchema,
  ArtifactSourceIdSchema,
  ArtifactSourceSchema,
  PublishArtifactSchema,
  SaveArtifactSourceSchema,
  SourceArtifactSchema,
  VmTemplateDownloadSchema,
  type ArtifactSource,
  type ArtifactSourceCatalogue,
  type ArtifactSourceDisplayCatalogue,
  type PublishArtifact,
  type SaveArtifactSource,
  type SourceArtifact,
  type VmTemplateDownload,
} from "@hitchlet/contracts";
import { parseResponse } from "./response.js";
import { randomKey, readRequest } from "./request.js";
import type { HttpTransport } from "./transport.js";

const root = "/v1/admin/artifact-sources";

/** Administrator API for the release registry and its live catalogue. */
export class ArtifactSourceCommands {
  /** @param transport - Existing authenticated SDK transport. */
  public constructor(private readonly transport: HttpTransport) {}

  /** @returns Source configuration and currently advertised artifact versions. */
  public async list(): Promise<ArtifactSourceCatalogue> {
    return this.transport.request(root, "GET", undefined, (value: unknown) =>
      parseResponse(ArtifactSourceCatalogueSchema, value),
    );
  }

  /** @returns Live artifact versions with the available display details. */
  public async listForDisplay(): Promise<ArtifactSourceDisplayCatalogue> {
    return this.transport.request(
      root + "?display=1",
      "GET",
      undefined,
      (value: unknown) =>
        parseResponse(ArtifactSourceDisplayCatalogueSchema, value),
    );
  }

  /** Same-origin browser download using the current administrator session. */
  public templateDownloadPath(id: string, input: VmTemplateDownload): string {
    const query = new URLSearchParams(VmTemplateDownloadSchema.parse(input));
    return sourcePath(id) + "/templates/download?" + query.toString();
  }

  /** Reads saved settings even when the registry cannot be reached. */
  public async settings(id: string): Promise<ArtifactSource | null> {
    return this.transport.request(
      sourcePath(id),
      "GET",
      undefined,
      (value: unknown) => parseResponse(ArtifactSourceSchema.nullable(), value),
    );
  }

  /**
   * Writes versioned source settings and optional credentials.
   * @param id - Registry source identifier.
   * @param input - Source settings.
   * @returns Saved settings without secret material.
   */
  public async save(
    id: string,
    input: SaveArtifactSource,
  ): Promise<ArtifactSource> {
    return this.transport.request(
      sourcePath(id),
      "PUT",
      readRequest(SaveArtifactSourceSchema, input),
      (value: unknown) => parseResponse(ArtifactSourceSchema, value),
      { key: randomKey(), retry: false },
    );
  }

  /**
   * Checks connectivity to both configured endpoints.
   * @param id - Registry source identifier.
   * @returns Origin and optional cache availability.
   */
  public async check(
    id: string,
  ): Promise<{ origin: boolean; cache: boolean | null }> {
    return this.transport.request(
      sourcePath(id) + "/check",
      "GET",
      undefined,
      (value: unknown) => parseResponse(ArtifactSourceCheckSchema, value),
    );
  }

  /**
   * Streams a package file to the Controller for native OCI publishing.
   * @param id - Registry source identifier.
   * @param input - Publication metadata including the original file name.
   * @param file - Browser File/Blob, Web byte stream, or Node file stream.
   * @param expectedVersion - Registry configuration version selected for the upload.
   * @param signal - Allows the caller to cancel a long-running upload.
   * @returns The digest verified and read back after upload.
   */
  public async publish(
    id: string,
    input: PublishArtifact,
    file: Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
    expectedVersion: number,
    signal?: AbortSignal,
  ): Promise<SourceArtifact> {
    const metadata: string = JSON.stringify(
      readRequest(PublishArtifactSchema, input),
    );
    const bytes: Uint8Array = new TextEncoder().encode(metadata);
    const encoded: string = btoa(
      Array.from(bytes, (byte: number): string =>
        String.fromCharCode(byte),
      ).join(""),
    )
      .replace(/\+/gu, "-")
      .replace(/\//gu, "_")
      .replace(/=+$/u, "");
    return this.transport.request(
      sourcePath(id) + "/publications",
      "POST",
      undefined,
      (value: unknown) => parseResponse(SourceArtifactSchema, value),
      {
        key: randomKey(),
        expectedVersion,
        retry: false,
        artifactUpload: {
          file: publicationBody(file),
          metadata: encoded,
          ...(signal ? { signal } : {}),
        },
      },
    );
  }
}

/**
 * Adapts a Node file stream without buffering it or using Node-specific browser imports.
 * @param file - Binary publication from the caller.
 * @returns A Fetch body preserving backpressure and cancellation.
 */
function publicationBody(
  file: Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): Blob | ReadableStream<Uint8Array> {
  if ("getReader" in file || !(Symbol.asyncIterator in file)) return file;
  const chunks = file[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return?.();
    },
  });
}

/**
 * Builds the path of one known source.
 * @param id - Source identifier.
 * @returns API path for administrator operations.
 */
function sourcePath(id: string): string {
  return root + "/" + readRequest(ArtifactSourceIdSchema, id);
}
