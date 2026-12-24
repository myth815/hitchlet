BEGIN IMMEDIATE;
ALTER TABLE lease_profiles ADD COLUMN events_read_through_ms INTEGER
  CHECK (events_read_through_ms IS NULL OR events_read_through_ms >= 0);
INSERT INTO schema_migrations(version, description, applied_at_ms)
  VALUES (48, 'Track Docker event reads independently of profile samples', CAST(unixepoch('subsec')*1000 AS INTEGER));
COMMIT;
