-- Verified Registry staging is temporary native data owned by one allocation,
-- not a new consumer version or an original stopped-capture replica.
CREATE TABLE checkout_storage_staged_replicas (
  allocation_id TEXT NOT NULL REFERENCES allocations(id) ON DELETE RESTRICT,
  generation INTEGER NOT NULL CHECK(generation>0),
  provision_operation_id TEXT NOT NULL REFERENCES operations(id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  replica_id TEXT NOT NULL UNIQUE,
  source_replica_id TEXT NOT NULL,
  prepared_json TEXT NOT NULL CHECK(json_valid(prepared_json)),
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  cleanup_json TEXT CHECK(cleanup_json IS NULL OR json_valid(cleanup_json)),
  PRIMARY KEY(allocation_id,generation,version_id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id),
  FOREIGN KEY(owner_id,source_replica_id) REFERENCES checkout_storage_replicas(owner_id,id)
);
