import {
  ImageSummarySchema,
  ImageVersionViewSchema,
  type ImageSummary,
  type ImageVersionView,
} from "@hitchlet/contracts";
import type {
  ConsumerImageScope,
  ImageCatalogReadStore,
} from "@hitchlet/images";
import type { Storage } from "../index.js";
import { isRecord, json, type ReadRow } from "../read-projection.js";

/** Reads published images in the consumer's authorized catalog. */
export class SQLiteImageReadStore implements ImageCatalogReadStore {
  constructor(private readonly storage: Storage) {}

  async consumerImageScope(consumerId: string): Promise<ConsumerImageScope> {
    const row = await this.storage.get<ReadRow>(
      "SELECT authorization_json FROM consumers WHERE id=? AND status='active'",
      [consumerId],
    );
    const authorization: unknown = json(row?.authorization_json);
    if (!isRecord(authorization)) return [];
    return authorization.imageIds === "all"
      ? "all"
      : Array.isArray(authorization.imageIds) &&
          authorization.imageIds.every(
            (id): id is string => typeof id === "string",
          )
        ? authorization.imageIds
        : [];
  }
  async images(
    consumerId: string,
    imageIds: "all" | readonly string[],
    afterId: string | null,
    limit: number,
  ): Promise<readonly ImageSummary[]> {
    if (imageIds !== "all" && imageIds.length === 0) return [];
    const scoped =
      imageIds === "all"
        ? "1=1"
        : `i.id IN (${imageIds.map(() => "?").join(",")})`;
    const rows = await this.storage.all<ReadRow>(
      `SELECT i.id,i.name,i.description FROM images i WHERE i.status='active' AND (${scoped}) AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?)
      AND EXISTS(SELECT 1 FROM image_versions v WHERE v.image_id=i.id AND v.status='published') AND (? IS NULL OR i.id>?) ORDER BY i.id LIMIT ?`,
      [
        ...(imageIds === "all" ? [] : imageIds),
        consumerId,
        afterId,
        afterId,
        limit,
      ],
    );
    return ImageSummarySchema.array().parse(rows);
  }
  async imageVersion(
    versionId: string,
    consumerId: string,
    imageIds: "all" | readonly string[],
  ): Promise<ImageVersionView | null> {
    if (imageIds !== "all" && !imageIds.length) return null;
    const scoped =
      imageIds === "all"
        ? "1=1"
        : `i.id IN (${imageIds.map(() => "?").join(",")})`;
    const version = await this.storage.get<ReadRow>(
      `SELECT v.id,v.image_id,v.version,v.status,min(a.minimum_cpu_millis) AS minimum_cpu_millis,min(a.minimum_memory_mib) AS minimum_memory_mib,min(a.minimum_scratch_mib) AS minimum_scratch_mib
      FROM image_versions v JOIN images i ON i.id=v.image_id JOIN image_artifacts a ON a.image_version_id=v.id WHERE v.id=? AND v.status='published' AND i.status='active'
      AND (${scoped}) AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?) GROUP BY v.id`,
      [versionId, ...(imageIds === "all" ? [] : imageIds), consumerId],
    );
    if (!version) return null;
    const artifacts = await this.storage.all<ReadRow>(
      "SELECT id,backend_kind,environment_kind,architecture,guest_os,content_digest,access_recipe_json FROM image_artifacts WHERE image_version_id=? ORDER BY id",
      [versionId],
    );
    return ImageVersionViewSchema.parse({
      id: version.id,
      imageId: version.image_id,
      version: version.version,
      status: version.status,
      minimumResources: {
        cpuMillis: Number(version.minimum_cpu_millis),
        memoryMiB: Number(version.minimum_memory_mib),
        scratchMiB: Number(version.minimum_scratch_mib),
      },
      artifacts: artifacts.map(projectArtifact),
    });
  }
}

/** Maps a durable image artifact to the fields in the public catalog. */
function projectArtifact(row: ReadRow) {
  const recipe: unknown = json(row.access_recipe_json);
  const accessProtocols =
    isRecord(recipe) && Array.isArray(recipe.accessProtocols)
      ? recipe.accessProtocols.filter(
          (item): item is "ssh" | "rdp" | "vnc" =>
            item === "ssh" || item === "rdp" || item === "vnc",
        )
      : [];
  return {
    id: row.id,
    provider: row.backend_kind,
    kind: row.environment_kind,
    architecture: row.architecture,
    guestOs: row.guest_os,
    digest: row.content_digest,
    accessProtocols,
  };
}
