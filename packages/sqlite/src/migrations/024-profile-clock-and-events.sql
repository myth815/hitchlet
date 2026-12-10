BEGIN EXCLUSIVE;

ALTER TABLE lease_profiles ADD COLUMN cursor_clock_offset_ms INTEGER;

CREATE TABLE lease_profile_events (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  runtime_at_ms INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  exit_code INTEGER,
  PRIMARY KEY (lease_id, session_id, runtime_at_ms)
) STRICT;
CREATE INDEX lease_profile_events_window ON lease_profile_events(lease_id, observed_at_ms);

-- While a lease can replay native events, retain the identities that must stay excluded.
CREATE TABLE lease_profile_retired_events (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  runtime_at_ms INTEGER NOT NULL,
  PRIMARY KEY (lease_id, session_id, runtime_at_ms)
) STRICT;

INSERT INTO lease_profile_events(lease_id,session_id,runtime_at_ms,observed_at_ms,exit_code)
SELECT lease_id,session_id,oom_at_ms,oom_at_ms,oom_exit_code
FROM lease_profiles WHERE oom_at_ms IS NOT NULL;

ALTER TABLE lease_profiles DROP COLUMN oom_at_ms;
ALTER TABLE lease_profiles DROP COLUMN oom_exit_code;

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (24, 'Preserve profile clock anchors and native OOM history', CAST(unixepoch('now') AS INTEGER) * 1000);

COMMIT;
