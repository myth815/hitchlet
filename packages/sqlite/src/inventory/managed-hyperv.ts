/** Bind the current verified runtime to its enrolled device on this machine. */
export const deviceHyperV = `
  n.backend_kind='hyperv' AND EXISTS (
    SELECT 1 FROM provider_connections c
    JOIN provider_connection_revisions r ON r.id=c.current_revision_id
      AND r.connection_id=c.id
      AND r.verified_runtime_identity_id=n.runtime_identity_id
    JOIN host_enrollments e ON e.id=r.provider_endpoint_id AND e.machine_id=n.machine_id
    WHERE c.id=n.provider_connection_id AND c.backend_kind='hyperv'
      AND c.runtime_identity_id=n.runtime_identity_id AND c.enabled=1
      AND r.endpoint_ref='device://'||e.id AND e.device_credential_hash IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=n.machine_id)
      AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||n.id)
  )`;

/** Only an installation owned by the device gets the default admission preference. */
export const managedHyperV = `
  ${deviceHyperV} AND EXISTS (
    SELECT 1 FROM engine_installations i
    JOIN provider_connections c ON c.id=n.provider_connection_id
    JOIN provider_connection_revisions r ON r.id=c.current_revision_id
    WHERE i.runtime_identity_id=n.runtime_identity_id AND i.enrollment_id=r.provider_endpoint_id
  )`;

/** Initial setup can continue with the default switch on, but never during a pause. */
export const hyperVSetupAdmission = `(n.admission='disabled' OR
  (n.admission='enabled' AND n.capabilities_json='{}' AND ${managedHyperV}))`;
