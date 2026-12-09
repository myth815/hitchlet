BEGIN IMMEDIATE;

ALTER TABLE source_artifacts ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata));
UPDATE source_artifacts SET metadata = json_object('version', reference) WHERE reference NOT LIKE 'sha256:%';

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (21, 'OCI artifact display metadata', unixepoch('now') * 1000);

COMMIT;
