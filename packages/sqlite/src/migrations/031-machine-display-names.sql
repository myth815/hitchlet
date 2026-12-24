CREATE TABLE machines_with_display_names (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  site_id TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'cloud')),
  usage_mode TEXT NOT NULL CHECK (usage_mode IN ('shared', 'dedicated')),
  host_os TEXT NOT NULL CHECK (host_os IN ('windows', 'macos', 'linux')),
  architecture TEXT NOT NULL CHECK (architecture IN ('amd64', 'arm64')),
  admission TEXT NOT NULL DEFAULT 'disabled' CHECK (admission IN ('enabled', 'draining', 'disabled')),
  desired_power TEXT NOT NULL DEFAULT 'unchanged' CHECK (desired_power IN ('unchanged', 'on', 'off', 'sleeping')),
  observed_power TEXT NOT NULL DEFAULT 'unknown' CHECK (observed_power IN ('on', 'off', 'sleeping', 'unknown')),
  power_lifecycle TEXT NOT NULL DEFAULT 'unknown' CHECK (power_lifecycle IN
    ('idle', 'draining', 'shutdown_requested', 'off_expected', 'off_confirmed', 'waking', 'unknown')),
  power_cycle_id TEXT,
  power_transition_id TEXT,
  shutdown_operation_id TEXT REFERENCES operations(id) ON DELETE RESTRICT,
  accepted_shutdown_receipt_id TEXT REFERENCES agent_receipts(id) ON DELETE RESTRICT,
  out_of_band_evidence_id TEXT,
  shutdown_accepted_at_ms INTEGER,
  wake_not_before_ms INTEGER,
  wake_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (wake_attempt_count >= 0),
  power_transition_deadline_ms INTEGER,
  machine_epoch INTEGER NOT NULL DEFAULT 1 CHECK (machine_epoch > 0),
  policy_id TEXT REFERENCES policies(id) ON DELETE RESTRICT,
  labels_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(labels_json)),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(capabilities_json)),
  management_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(management_json)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
  updated_at_ms INTEGER NOT NULL DEFAULT (unixepoch('now') * 1000),
  CHECK (power_lifecycle NOT IN ('shutdown_requested', 'off_expected', 'waking')
      OR (power_cycle_id IS NOT NULL AND power_transition_id IS NOT NULL
          AND power_transition_deadline_ms IS NOT NULL)),
  CHECK (power_lifecycle <> 'off_expected' OR (shutdown_accepted_at_ms IS NOT NULL AND wake_not_before_ms IS NOT NULL
      AND wake_not_before_ms >= shutdown_accepted_at_ms)),
  CHECK (power_lifecycle <> 'off_confirmed' OR observed_power = 'off')
) STRICT;

INSERT INTO machines_with_display_names SELECT * FROM machines;
DROP TABLE machines;
ALTER TABLE machines_with_display_names RENAME TO machines;

CREATE UNIQUE INDEX machine_plug_binding_id ON machines(json_extract(management_json,'$.smartPlugBinding.id'))
  WHERE json_extract(management_json,'$.smartPlugBinding.id') IS NOT NULL;
CREATE UNIQUE INDEX machine_plug_device_id ON machines(json_extract(management_json,'$.smartPlugBinding.device.deviceId'))
  WHERE json_extract(management_json,'$.smartPlugBinding.device.deviceId') IS NOT NULL;
CREATE UNIQUE INDEX machine_plug_mac ON machines(lower(json_extract(management_json,'$.smartPlugBinding.device.macAddress')))
  WHERE json_extract(management_json,'$.smartPlugBinding.device.macAddress') IS NOT NULL;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (31,'Allow repeated machine display names',unixepoch('now')*1000);
