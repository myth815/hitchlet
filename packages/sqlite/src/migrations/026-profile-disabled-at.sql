BEGIN EXCLUSIVE;

ALTER TABLE lease_profiles ADD COLUMN disabled_at_ms INTEGER;

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (26, 'Keep the cutoff when a tenant stops monitoring', CAST(unixepoch('now') AS INTEGER) * 1000);

COMMIT;
