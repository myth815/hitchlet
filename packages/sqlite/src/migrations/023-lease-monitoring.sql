BEGIN EXCLUSIVE;

CREATE TABLE lease_profiles (
  lease_id TEXT PRIMARY KEY REFERENCES leases(id),
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  allocation_id TEXT NOT NULL REFERENCES allocations(id),
  generation INTEGER NOT NULL,
  container_id TEXT NOT NULL,
  connection_revision_id TEXT NOT NULL,
  runtime_identity_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  opened_at_ms INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 60),
  retention_days INTEGER NOT NULL CHECK (retention_days BETWEEN 1 AND 30),
  state TEXT NOT NULL CHECK (state IN ('off', 'starting', 'running', 'disconnected', 'stopping')),
  cursor_stream TEXT,
  cursor_sequence INTEGER,
  last_sample_at_ms INTEGER,
  oom_at_ms INTEGER,
  oom_exit_code INTEGER
) STRICT;
CREATE INDEX lease_profiles_ticket ON lease_profiles(ticket_id, opened_at_ms DESC);
CREATE INDEX lease_profiles_active ON lease_profiles(enabled, state);

CREATE TABLE lease_profile_samples (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  stream_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  sample_json TEXT NOT NULL CHECK (json_valid(sample_json)),
  PRIMARY KEY (lease_id, stream_id, sequence)
) STRICT;
CREATE INDEX lease_profile_samples_window ON lease_profile_samples(lease_id, observed_at_ms, sequence);

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (23, 'Store opt-in Lease performance sessions and time series', CAST(unixepoch('now') AS INTEGER) * 1000);

COMMIT;
