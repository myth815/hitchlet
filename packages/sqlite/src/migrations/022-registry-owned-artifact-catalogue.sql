BEGIN IMMEDIATE;

DELETE FROM artifact_sources WHERE id <> 'registry';

DROP TABLE source_artifacts;

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (22, 'Authoritative remote artifact catalogue', unixepoch('now') * 1000);

COMMIT;
