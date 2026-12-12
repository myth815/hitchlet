BEGIN IMMEDIATE;
CREATE TABLE lease_remote_services (
  lease_id TEXT NOT NULL REFERENCES leases(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  protocol TEXT NOT NULL CHECK(protocol IN ('ssh','vnc')),
  allocation_id TEXT NOT NULL REFERENCES allocations(id),
  state TEXT NOT NULL CHECK(state IN ('opening','ready','closing','unavailable')),
  secret_ref TEXT NOT NULL,
  username TEXT,
  fingerprint TEXT,
  issue TEXT,
  PRIMARY KEY(lease_id,generation,protocol)
) STRICT;
INSERT INTO schema_migrations(version, description, applied_at_ms) VALUES (46, 'Lease-scoped Docker remote services', CAST(unixepoch('subsec')*1000 AS INTEGER));
COMMIT;
