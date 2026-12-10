BEGIN EXCLUSIVE;

ALTER TABLE lease_profiles ADD COLUMN restart_pending INTEGER NOT NULL DEFAULT 0
  CHECK (restart_pending IN (0, 1));

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (25, 'Finish pending profile receipts before reopening collection', CAST(unixepoch('now') AS INTEGER) * 1000);

COMMIT;
