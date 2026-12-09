import { ArtifactSourceSchema } from "@hitchlet/contracts";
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

/** SQLite adapter for release registry connection settings. */
export class SQLiteArtifactSourceStore implements ArtifactSourceStore {
  /** @param db - Controller storage connection. */
  public constructor(private readonly db: Storage) {}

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
            "UPDATE artifact_sources SET name=?,origin=?,cache_origin=?,version=?,credential_ref=? WHERE id=? AND version=?",
            [
              source.name,
              source.origin,
              source.cacheOrigin,
              source.version,
              record.credentialRef,
              source.id,
              expectedVersion,
            ],
          );
    return Number(result.changes) === 1;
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
