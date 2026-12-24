// Restore the actual v39 shape before migration tests rewind to an older version.
export const beforeScanSettings = [
  "ALTER TABLE lease_profiles DROP COLUMN events_read_through_ms",
  "DROP TABLE lease_remote_services",
  "DROP TABLE private_cloud_scan_settings",
  "DELETE FROM schema_migrations WHERE version>=43",
  "PRAGMA user_version=42",
];
export const beforeSmartPlugs = [
  ...beforeScanSettings,
  "DROP TABLE machine_plug_bindings",
  "DROP TABLE smart_plugs",
  "DROP TABLE plug_secret_cleanup",
  "ALTER TABLE power_samples DROP COLUMN binding_id",
  "CREATE UNIQUE INDEX energy_meter_identity ON machines(json_extract(energy_settings_json,'$.plug.deviceId')) WHERE json_extract(energy_settings_json,'$.plug.deviceId') IS NOT NULL",
  "DELETE FROM schema_migrations WHERE version=42",
  "PRAGMA user_version=41",
];
export const beforePowerEvidence = [
  ...beforeSmartPlugs,
  "ALTER TABLE host_enrollments DROP COLUMN device_live_seen_at_ms",
  "ALTER TABLE host_enrollments DROP COLUMN device_cut_at_ms",
  "ALTER TABLE host_enrollments DROP COLUMN device_cut_boot_id",
  "DELETE FROM schema_migrations WHERE version=41",
  "PRAGMA user_version=40",
];
export const beforeEnergy = [
  ...beforePowerEvidence,
  "DROP INDEX energy_meter_identity",
  "DROP INDEX allocation_power_active",
  "DROP INDEX environment_power_active",
  "DROP TABLE power_samples",
  "DROP TRIGGER reset_idle_on_hold",
  "DROP TRIGGER reset_idle_on_claim",
  "ALTER TABLE machines DROP COLUMN energy_settings_json",
  "ALTER TABLE machines DROP COLUMN energy_idle_since_ms",
  "ALTER TABLE machines DROP COLUMN power_stop_reason",
  "ALTER TABLE machines DROP COLUMN power_review_id",
  "ALTER TABLE host_enrollments DROP COLUMN device_boot_id",
  "ALTER TABLE host_enrollments DROP COLUMN device_boot_seen_at_ms",
  "ALTER TABLE host_enrollments DROP COLUMN device_presence",
  ...["id", "device.deviceId", "device.macAddress"].map(
    (field, index) =>
      "CREATE UNIQUE INDEX machine_plug_" +
      ["binding_id", "device_id", "mac"][index] +
      " ON machines(json_extract(management_json,'$.smartPlugBinding." +
      field +
      "'))",
  ),
  "CREATE UNIQUE INDEX machine_active_power_intent ON operations(machine_id) WHERE kind LIKE 'power.%' AND state IN ('planned','running','unknown')",
  "DELETE FROM schema_migrations WHERE version=40",
  "PRAGMA user_version=39",
];
