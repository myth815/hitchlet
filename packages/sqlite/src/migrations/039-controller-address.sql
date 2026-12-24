BEGIN IMMEDIATE;

ALTER TABLE installations ADD COLUMN controller_origin TEXT;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (39,'Store the device-facing Controller address',unixepoch('now')*1000);

COMMIT;
