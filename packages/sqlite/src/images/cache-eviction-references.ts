/** SQL expressions for an image cache key. Callers provide trusted query column names. */
interface LocalImageKeyColumns {
  /** Node containing the physical Engine, unique per runtime identity. */
  readonly nodeId: string;
  /** Catalog artifact for the cache being considered. */
  readonly artifactId: string;
  /** Digest of the local image reference. */
  readonly digest: string;
}

/**
 * Matches live allocation or qualification references to a local image.
 * @param target - Columns or bound expressions for the Engine-scoped cache key.
 * @returns SQL expression that is true when the local image has a live use.
 */
export function localImageInUseSql(target: LocalImageKeyColumns): string {
  return `(EXISTS(
            SELECT 1 FROM allocations lease
            JOIN image_artifacts leased_artifact ON leased_artifact.id=lease.image_artifact_id
            WHERE lease.node_id=${target.nodeId} AND leased_artifact.content_digest=${target.digest}
              AND lease.cleanup_status<>'complete'
          ) OR EXISTS(
            SELECT 1 FROM image_validations validation
            JOIN image_artifacts validated_artifact ON validated_artifact.id=validation.image_artifact_id
            WHERE validation.node_id=${target.nodeId} AND validated_artifact.content_digest=${target.digest}
              AND validation.state IN ('queued','running','releasing')
              AND json_extract(validation.checks_json,'$.scheduler') IN ('queued','running')
          ))`;
}

/**
 * Matches local uses, cache aliases, and pending pulls on the same physical Engine.
 * @param target - Columns or bound expressions for the Engine-scoped cache key.
 * @returns SQL expression that is true when an eviction is blocked.
 */
export function localImageEvictionBlockedSql(
  target: LocalImageKeyColumns,
): string {
  return `(${localImageInUseSql(target)} OR EXISTS(
            SELECT 1 FROM image_caches peer
            JOIN image_artifacts peer_artifact ON peer_artifact.id=peer.image_artifact_id
            WHERE peer.node_id=${target.nodeId} AND peer_artifact.content_digest=${target.digest}
              AND peer.image_artifact_id<>${target.artifactId}
              AND peer.observed_state NOT IN ('missing','invalid')
          ) OR EXISTS(
            SELECT 1 FROM operations pull
            JOIN image_artifacts pulled_artifact ON pulled_artifact.id=pull.image_artifact_id
            WHERE pull.node_id=${target.nodeId} AND pulled_artifact.content_digest=${target.digest}
              AND pull.kind='image-cache.pull' AND pull.state IN ('planned','running','unknown')
          ))`;
}
