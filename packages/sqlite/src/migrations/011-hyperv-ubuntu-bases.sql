BEGIN IMMEDIATE;
CREATE TABLE hyperv_ubuntu_bases (
  allocation_id TEXT PRIMARY KEY REFERENCES allocations(id) ON DELETE RESTRICT,
  request_hash TEXT NOT NULL CHECK (length(request_hash)=64),
  requested_by TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  docker_node_id TEXT UNIQUE REFERENCES nodes(id) ON DELETE RESTRICT,
  docker_request_hash TEXT CHECK (length(docker_request_hash)=64),
  release_requested_at_ms INTEGER,
  CHECK ((docker_node_id IS NULL)=(docker_request_hash IS NULL))
) STRICT;
CREATE TRIGGER hyperv_base_draining_no_new_claim
BEFORE INSERT ON capacity_claims
WHEN EXISTS (
  SELECT 1 FROM capacity_pools p JOIN hyperv_ubuntu_bases b ON b.allocation_id=p.parent_allocation_id
  WHERE p.id=NEW.pool_id AND b.release_requested_at_ms IS NOT NULL
)
BEGIN SELECT RAISE(ABORT,'Hyper-V base is draining'); END;
INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (11,'Platform Hyper-V Ubuntu bases with managed Docker child pools',unixepoch('now')*1000);
COMMIT;
