import type { Storage } from "../../persistence/index.js";
import { SQLiteImageReadStore } from "../storage/read-store.js";
import { isRecord, json } from "../../persistence/read-projection.js";

/** Reads a consumer's authorized published images and current version details. */
export class ImageQueries {
  private readonly store: SQLiteImageReadStore;

  /**
   * Binds catalog queries to the controller database.
   * @param storage - The controller database.
   */
  constructor(storage: Storage) {
    this.store = new SQLiteImageReadStore(storage);
  }

  async images(consumerId: string, afterId: string | null, limit: number) {
    const scope = await this.store.consumerImageScope(consumerId);
    const authorization = isRecord(json(scope?.authorization_json))
      ? (json(scope?.authorization_json) as Record<string, unknown>)
      : {};
    const imageIds =
      authorization.imageIds === "all"
        ? "all"
        : Array.isArray(authorization.imageIds) &&
            authorization.imageIds.every((id) => typeof id === "string")
          ? (authorization.imageIds as string[])
          : [];
    return this.store.images(consumerId, imageIds, afterId, limit);
  }
  async imageVersion(consumerId: string, versionId: string) {
    const scope = await this.store.consumerImageScope(consumerId);
    const authorization = isRecord(json(scope?.authorization_json))
      ? (json(scope?.authorization_json) as Record<string, unknown>)
      : {};
    const imageIds =
      authorization.imageIds === "all"
        ? "all"
        : Array.isArray(authorization.imageIds) &&
            authorization.imageIds.every((id) => typeof id === "string")
          ? (authorization.imageIds as string[])
          : [];
    const version = await this.store.imageVersion(
      versionId,
      consumerId,
      imageIds,
    );
    if (!version) return null;
    return { version, artifacts: await this.store.imageArtifacts(versionId) };
  }
}
