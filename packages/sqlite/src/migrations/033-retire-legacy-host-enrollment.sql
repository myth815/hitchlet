BEGIN IMMEDIATE;

DELETE FROM host_enrollments WHERE machine_id IS NULL AND host_identity IS NULL;
UPDATE host_enrollments SET attachment_json=NULL WHERE machine_id IS NULL;
ALTER TABLE host_enrollments DROP COLUMN display_name;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (33,'Retire legacy host registration records',unixepoch('now')*1000);

COMMIT;
