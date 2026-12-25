/** An installed device engine may accept new work once qualified. Its
 * admission preference is independent of the evidence used for placement. */
export const managedHyperV = `
  n.backend_kind='hyperv' AND EXISTS (
    SELECT 1 FROM engine_installations i
    JOIN host_enrollments e ON e.id=i.enrollment_id AND e.machine_id=n.machine_id
    JOIN provider_connections c ON c.id=n.provider_connection_id
      AND c.runtime_identity_id=n.runtime_identity_id AND c.enabled=1
    JOIN provider_connection_revisions r ON r.id=c.current_revision_id
      AND r.verified_runtime_identity_id=n.runtime_identity_id
      AND r.endpoint_ref='device://'||e.id AND r.provider_endpoint_id=e.id
    WHERE i.runtime_identity_id=n.runtime_identity_id
      AND e.device_credential_hash IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM host_retirements h WHERE h.machine_id=n.machine_id)
      AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.dedup_key='engine-retirement:'||n.id)
  )`;

/** Initial setup can continue with the default switch on, but never during a pause. */
export const hyperVSetupAdmission = `(n.admission='disabled' OR
  (n.admission='enabled' AND n.capabilities_json='{}' AND ${managedHyperV}))`;
