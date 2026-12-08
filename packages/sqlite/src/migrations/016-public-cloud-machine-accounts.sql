BEGIN IMMEDIATE;
CREATE TABLE public_cloud_machine_accounts (
  machine_id TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
  cloud_account_id TEXT NOT NULL REFERENCES public_cloud_accounts(id) ON DELETE RESTRICT
) STRICT;
INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (16, 'Cloud machine account ownership', unixepoch('now')*1000);
COMMIT;
