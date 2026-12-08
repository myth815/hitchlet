BEGIN IMMEDIATE;

CREATE TABLE artifact_sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    origin TEXT NOT NULL,
    cache_origin TEXT,
    version INTEGER NOT NULL,
    credential_ref TEXT
) STRICT;

CREATE TABLE source_artifacts (
    source_id TEXT NOT NULL,
    repository TEXT NOT NULL,
    digest TEXT NOT NULL,
    reference TEXT NOT NULL,
    kind TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    PRIMARY KEY (source_id, repository, digest)
) STRICT;

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (20, 'OCI artifact source catalogue', unixepoch('now') * 1000);

COMMIT;
