/** Storage selection applies to managed native engines; Simulator has its own backing store. */
export function engineStorageConfigured(node: string, engine: string): string {
  return `(${engine}.engine_storage_json IS NOT NULL OR json_extract(${node}.config_json,'$.executionMode')='simulator')`;
}

/** A connected native scope with one current storage selection can be used when the operator enables the host. */
export function machineStorageConfigured(machine: string): string {
  return `EXISTS(SELECT 1 FROM nodes n JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
    JOIN provider_connections pc ON pc.id=n.provider_connection_id AND pc.enabled=1
    JOIN provider_connection_revisions cr ON cr.id=pc.current_revision_id AND cr.verified_runtime_identity_id=ri.id
    WHERE n.machine_id=${machine}.id AND n.admission='enabled' AND ${engineStorageConfigured("n", "ri")})`;
}
