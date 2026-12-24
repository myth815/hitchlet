BEGIN IMMEDIATE;

ALTER TABLE host_enrollments ADD COLUMN device_credential_hash TEXT;
ALTER TABLE host_enrollments ADD COLUMN device_last_seen_at_ms INTEGER;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (36,'Persist device service identity and last connection',unixepoch('now')*1000);

COMMIT;
