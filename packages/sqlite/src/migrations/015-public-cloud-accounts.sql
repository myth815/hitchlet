BEGIN IMMEDIATE;
CREATE TABLE public_cloud_accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  credential_ref TEXT NOT NULL UNIQUE
) STRICT;
INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (15, 'Public cloud account configuration', unixepoch('now')*1000);
COMMIT;
