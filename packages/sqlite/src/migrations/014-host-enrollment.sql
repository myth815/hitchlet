BEGIN IMMEDIATE;
CREATE TABLE host_enrollments (
  id TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL,
  display_name TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at_ms INTEGER NOT NULL,
  host_identity TEXT UNIQUE,
  attachment_json TEXT CHECK (attachment_json IS NULL OR json_valid(attachment_json)),
  destination_json TEXT CHECK (destination_json IS NULL OR json_valid(destination_json)),
  error TEXT CHECK (error IN ('bootstrap_failed','ssh_unreachable')),
  machine_id TEXT UNIQUE REFERENCES machines(id),
  snapshot_json TEXT CHECK (snapshot_json IS NULL OR json_valid(snapshot_json))
) STRICT;
INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (14, 'SSH host enrollment and hardware inventory', unixepoch('now')*1000);
COMMIT;
