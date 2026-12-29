/** Timestamp of the Windows role in a partial or complete device report. */
export function hypervRoleObservedAt(
  snapshot: "snapshot_json" | "e.snapshot_json",
): string {
  return `CASE WHEN json_type(${snapshot},'$.hypervObservedAtMs') IS NOT NULL
    THEN json_extract(${snapshot},'$.hypervObservedAtMs')
    ELSE json_extract(${snapshot},'$.enginesObservedAtMs') END`;
}
