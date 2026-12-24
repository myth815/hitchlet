BEGIN IMMEDIATE;
ALTER TABLE lease_remote_services ADD COLUMN desktop TEXT;
UPDATE lease_remote_services SET desktop='basic' WHERE protocol='vnc';
INSERT INTO schema_migrations(version, description, applied_at_ms) VALUES (47, 'Selected lease desktop package', CAST(unixepoch('subsec')*1000 AS INTEGER));
COMMIT;
