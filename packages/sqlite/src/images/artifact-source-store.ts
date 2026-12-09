import {
  ArtifactSourceSchema,
  ListedSourceArtifactSchema,
  SourceArtifactSchema,
  type ArtifactDisplayMetadata,
  type ListedSourceArtifact,
  type SourceArtifact,
} from "@hitchlet/contracts";
import type {
  ArtifactSourceRecord,
  ArtifactSourceStore,
} from "@hitchlet/images";
import type { Storage } from "../index.js";

/** SQLite metadata for a configured source. */
interface SourceRow {
  readonly id: string;
  readonly name: string;
  readonly origin: string;
  readonly cache_origin: string | null;
  readonly version: bigint;
  readonly credential_ref: string | null;
}

/** SQLite adapter for the source catalogue. */
export class SQLiteArtifactSourceStore implements ArtifactSourceStore {
  /** @param db - Controller storage connection. */
  public constructor(private readonly db: Storage) {}

  /** @returns Configured sources in stable order. */
  public async list(): Promise<readonly ArtifactSourceRecord[]> {
    const records: SourceRow[] = await this.db.all<SourceRow>(
      "SELECT * FROM artifact_sources ORDER BY name COLLATE NOCASE, id",
    );
    return records.map(mapSource);
  }

  /**
   * Reads a source without resolving its secret.
   * @param id - Source identifier.
   * @returns Stored metadata and credential reference, if present.
   */
  public async find(id: string): Promise<ArtifactSourceRecord | undefined> {
    const row: SourceRow | undefined = await this.db.get<SourceRow>(
      "SELECT * FROM artifact_sources WHERE id = ?",
      [id],
    );
    return row ? mapSource(row) : undefined;
  }

  /**
   * Persists a source against its current version.
   * @param record - Configuration and protected credential reference.
   * @param expectedVersion - Version observed by the caller.
   * @returns Whether the change won the write.
   */
  public async save(
    record: ArtifactSourceRecord,
    expectedVersion: number,
  ): Promise<boolean> {
    const source = record.source;
    const result =
      expectedVersion === 0
        ? await this.db.run(
            "INSERT INTO artifact_sources (id,name,origin,cache_origin,version,credential_ref) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
            [
              source.id,
              source.name,
              source.origin,
              source.cacheOrigin,
              source.version,
              record.credentialRef,
            ],
          )
        : await this.db.run(
            "UPDATE artifact_sources SET name=?,cache_origin=?,version=?,credential_ref=? WHERE id=? AND version=?",
            [
              source.name,
              source.cacheOrigin,
              source.version,
              record.credentialRef,
              source.id,
              expectedVersion,
            ],
          );
    return Number(result.changes) === 1;
  }

  /**
   * Records the immutable digest only if the source version is still valid.
   * @param artifact - Registry readback already validated by the domain.
   * @param sourceVersion - Source version used for the registry request.
   * @param metadata - Human-readable details confirmed at registration.
   * @returns The persisted record, or undefined when the source changed.
   */
  public async register(
    artifact: SourceArtifact,
    sourceVersion: number,
    metadata: ArtifactDisplayMetadata = {},
  ): Promise<SourceArtifact | undefined> {
    const row: unknown = await this.db.get(
      `INSERT INTO source_artifacts (source_id,repository,kind,reference,digest,media_type,size_bytes,metadata)
            SELECT ?,?,?,?,?,?,?,?
            WHERE COALESCE((SELECT version FROM artifact_sources WHERE id=?),0)=?
            ON CONFLICT(source_id,repository,digest) DO UPDATE SET reference=excluded.reference,
                metadata=json_patch(source_artifacts.metadata,excluded.metadata)
            RETURNING source_id AS sourceId,repository,kind,reference,digest,media_type AS mediaType,size_bytes AS sizeBytes`,
      [
        artifact.sourceId,
        artifact.repository,
        artifact.kind,
        artifact.reference,
        artifact.digest,
        artifact.mediaType,
        artifact.sizeBytes,
        JSON.stringify(metadata),
        artifact.sourceId,
        sourceVersion,
      ],
    );
    return row ? mapArtifact(row) : undefined;
  }

  /**
   * @param includeDisplay - Whether to return display details along with the artifact identity.
   * @returns Immutable registrations visible in the admin catalogue.
   */
  public async listArtifacts(
    includeDisplay: boolean = false,
  ): Promise<readonly ListedSourceArtifact[]> {
    const rows: unknown[] = await this.db.all(
      `SELECT source_id AS sourceId,repository,kind,reference,digest,media_type AS mediaType,size_bytes AS sizeBytes${includeDisplay ? ",metadata" : ""}
            FROM source_artifacts ORDER BY source_id,repository,reference,digest`,
    );
    return rows.map(mapArtifact);
  }
}

/**
 * Reads an untrusted database row into the public source schema.
 * @param row - Stored source row.
 * @returns Metadata and protected credential reference.
 */
function mapSource(row: SourceRow): ArtifactSourceRecord {
  return {
    source: ArtifactSourceSchema.parse({
      id: row.id,
      name: row.name,
      origin: row.origin,
      cacheOrigin: row.cache_origin,
      version: Number(row.version),
      hasCredential: row.credential_ref !== null,
    }),
    credentialRef: row.credential_ref,
  };
}

/**
 * Converts SQLite integer values and validates persisted catalogue evidence.
 * @param row - Projection returned by SQLite.
 * @returns A validated artifact.
 */
function mapArtifact(row: unknown): SourceArtifact {
  if (typeof row !== "object" || row === null || !("sizeBytes" in row))
    throw new TypeError("Invalid artifact catalogue row");
  if ("metadata" in row && typeof row.metadata === "string") {
    return ListedSourceArtifactSchema.parse({
      ...row,
      metadata: JSON.parse(row.metadata),
      sizeBytes: Number(row.sizeBytes),
    });
  }
  return SourceArtifactSchema.parse({
    ...row,
    sizeBytes: Number(row.sizeBytes),
  });
}
