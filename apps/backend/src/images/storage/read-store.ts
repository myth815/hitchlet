import type { Storage } from "../../persistence/index.js";
import type { ReadRow } from "../../persistence/read-projection.js";

/** Reads published images in the consumer's authorized catalog. */
export class SQLiteImageReadStore {
  constructor(private readonly storage: Storage) {}

  consumerImageScope(consumerId: string) {
    return this.storage.get<ReadRow>(
      "SELECT authorization_json FROM consumers WHERE id=? AND status='active'",
      [consumerId],
    );
  }
  images(
    consumerId: string,
    imageIds: "all" | readonly string[],
    afterId: string | null,
    limit: number,
  ) {
    if (imageIds !== "all" && imageIds.length === 0) return Promise.resolve([]);
    const scoped =
      imageIds === "all"
        ? "1=1"
        : `i.id IN (${imageIds.map(() => "?").join(",")})`;
    return this.storage.all<ReadRow>(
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
  }
  imageVersion(
    versionId: string,
    consumerId: string,
    imageIds: "all" | readonly string[],
  ) {
    if (imageIds !== "all" && !imageIds.length)
      return Promise.resolve(undefined);
    const scoped =
      imageIds === "all"
        ? "1=1"
        : `i.id IN (${imageIds.map(() => "?").join(",")})`;
    return this.storage.get<ReadRow>(
      `SELECT v.id,v.image_id,v.version,v.status,min(a.minimum_cpu_millis) AS minimum_cpu_millis,min(a.minimum_memory_mib) AS minimum_memory_mib,min(a.minimum_scratch_mib) AS minimum_scratch_mib
      FROM image_versions v JOIN images i ON i.id=v.image_id JOIN image_artifacts a ON a.image_version_id=v.id WHERE v.id=? AND v.status='published' AND i.status='active'
      AND (${scoped}) AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?) GROUP BY v.id`,
      [versionId, ...(imageIds === "all" ? [] : imageIds), consumerId],
    );
  }
  imageArtifacts(versionId: string) {
    return this.storage.all<ReadRow>(
      "SELECT id,backend_kind,environment_kind,architecture,guest_os,content_digest,access_recipe_json FROM image_artifacts WHERE image_version_id=? ORDER BY id",
      [versionId],
    );
  }
}
