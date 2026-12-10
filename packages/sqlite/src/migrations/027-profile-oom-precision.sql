BEGIN EXCLUSIVE;

ALTER TABLE lease_profile_events RENAME TO lease_profile_events_ms;
ALTER TABLE lease_profile_retired_events RENAME TO lease_profile_retired_events_ms;
DROP INDEX lease_profile_events_window;

CREATE TABLE lease_profile_events (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  runtime_at_ms INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  exit_code INTEGER,
  nano_remainder INTEGER NOT NULL CHECK (nano_remainder BETWEEN -1 AND 999999),
  PRIMARY KEY (lease_id, runtime_at_ms, nano_remainder)
) STRICT;
CREATE INDEX lease_profile_events_window ON lease_profile_events(lease_id, observed_at_ms);

-- While a lease can replay native events, retain the identities that must stay excluded.
CREATE TABLE lease_profile_retired_events (
  lease_id TEXT NOT NULL REFERENCES lease_profiles(lease_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  runtime_at_ms INTEGER NOT NULL,
  nano_remainder INTEGER NOT NULL CHECK (nano_remainder BETWEEN -1 AND 999999),
  PRIMARY KEY (lease_id, runtime_at_ms, nano_remainder)
) STRICT;

INSERT OR IGNORE INTO lease_profile_events(lease_id,session_id,runtime_at_ms,observed_at_ms,exit_code,nano_remainder)
SELECT lease_id,session_id,runtime_at_ms,observed_at_ms,exit_code,-1
FROM lease_profile_events_ms ORDER BY rowid;

INSERT OR IGNORE INTO lease_profile_retired_events(lease_id,session_id,runtime_at_ms,nano_remainder)
SELECT lease_id,session_id,runtime_at_ms,-1 FROM lease_profile_retired_events_ms ORDER BY rowid;

DROP TABLE lease_profile_events_ms;
DROP TABLE lease_profile_retired_events_ms;

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (27, 'Keep precise native OOM identities', CAST(unixepoch('now') AS INTEGER) * 1000);

COMMIT;
