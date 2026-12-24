BEGIN;

CREATE TABLE system_profiles (
  scope TEXT NOT NULL CHECK (scope IN ('host','engine')),
  resource_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 60),
  release_json TEXT NOT NULL CHECK (json_valid(release_json)),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  latest_at_ms INTEGER,
  process_id INTEGER,
  failure TEXT CHECK (failure IN ('source_changed','runtime_unavailable','unsupported_runtime')),
  PRIMARY KEY (scope,resource_id)
) STRICT;

CREATE TABLE system_profile_samples (
  scope TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  uptime_ms INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  sample_json TEXT NOT NULL CHECK (json_valid(sample_json)),
  PRIMARY KEY (scope,resource_id,stream_id,uptime_ms),
  FOREIGN KEY (scope,resource_id) REFERENCES system_profiles(scope,resource_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX system_profile_samples_window ON system_profile_samples(scope,resource_id,at_ms);
CREATE INDEX system_profile_samples_retention ON system_profile_samples(at_ms);

INSERT INTO schema_migrations VALUES (28,'Store separate host and Docker daemon profiles',CAST(unixepoch('now') AS INTEGER)*1000);

COMMIT;
