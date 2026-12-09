import {
  ArtifactSourceCatalogueSchema,
  ArtifactSourceDisplayCatalogueSchema,
  ArtifactSourceCheckSchema,
  ArtifactSourceIdSchema,
  ArtifactSourceSchema,
  PublishArtifactSchema,
  RegisterArtifactSchema,
  SaveArtifactSourceSchema,
  SourceArtifactSchema,
  type ArtifactSource,
  type ArtifactSourceCatalogue,
  type ArtifactSourceDisplayCatalogue,
  type PublishArtifact,
  type RegisterArtifact,
  type SaveArtifactSource,
  type SourceArtifact,
} from "@hitchlet/contracts";
import type { HttpTransport } from "./transport.js";

const root = "/v1/admin/artifact-sources";

/** Administrator API for OCI sources, publishing and verified registration. */
export class ArtifactSourceCommands {
  /** @param transport - Existing authenticated SDK transport. */
  public constructor(private readonly transport: HttpTransport) {}

  /** @returns Source configuration and registered artifact versions. */
  public async list(): Promise<ArtifactSourceCatalogue> {
    return this.transport.request(root, "GET", undefined, (value: unknown) =>
      ArtifactSourceCatalogueSchema.parse(value),
    );
  }

  /** @returns Registered artifact versions with the available display details. */
  public async listForDisplay(): Promise<ArtifactSourceDisplayCatalogue> {
    return this.transport.request(
      root + "?display=1",
      "GET",
      undefined,
      (value: unknown) => ArtifactSourceDisplayCatalogueSchema.parse(value),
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
      SaveArtifactSourceSchema.parse(input),
      (value: unknown) => ArtifactSourceSchema.parse(value),
      { key: crypto.randomUUID(), retry: false },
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
      (value: unknown) => ArtifactSourceCheckSchema.parse(value),
    );
  }

  /**
   * Registers a remote artifact after inspecting the manifest.
   * @param id - Registry source identifier.
   * @param input - Existing artifact reference.
   * @returns The pinned artifact.
   */
  public async register(
    id: string,
    input: RegisterArtifact,
  ): Promise<SourceArtifact> {
    return this.transport.request(
      sourcePath(id) + "/artifacts",
      "POST",
      RegisterArtifactSchema.parse(input),
      (value: unknown) => SourceArtifactSchema.parse(value),
      { key: crypto.randomUUID() },
    );
  }

  /**
   * Streams a package file to the Controller for native OCI publishing.
   * @param id - Registry source identifier.
   * @param input - Publication metadata including the original file name.
   * @param file - Raw payload.
   * @returns The digest verified and read back after upload.
   */
  public async publish(
    id: string,
    input: PublishArtifact,
    file: Blob,
  ): Promise<SourceArtifact> {
    const metadata: string = JSON.stringify(PublishArtifactSchema.parse(input));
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
      (value: unknown) => SourceArtifactSchema.parse(value),
      {
        key: crypto.randomUUID(),
        retry: false,
        timeoutMilliseconds: 900_000,
        artifactUpload: { file, metadata: encoded },
      },
    );
  }
}

/**
 * Builds the path of one known source.
 * @param id - Source identifier.
 * @returns API path for administrator operations.
 */
function sourcePath(id: string): string {
  return root + "/" + ArtifactSourceIdSchema.parse(id);
}
