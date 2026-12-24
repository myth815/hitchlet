BEGIN IMMEDIATE;

ALTER TABLE host_enrollments DROP COLUMN error;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (32,'Remove host enrollment progress',unixepoch('now')*1000);

COMMIT;
