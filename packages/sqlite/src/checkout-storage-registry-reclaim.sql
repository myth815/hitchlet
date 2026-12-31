-- Original Storage-owned registry root retirement survives controller restarts.
-- Only the exact immutable owner replica can be detached; physical absence is
-- a separate disposition and requires a qualified receiver readback.
CREATE TABLE checkout_storage_registry_reclaim_grants (
  owner_id TEXT NOT NULL, version_id TEXT NOT NULL, replica_id TEXT NOT NULL,
  claim_id TEXT NOT NULL, grant_id TEXT NOT NULL, physical_id TEXT NOT NULL,
  digest TEXT NOT NULL, grant_json TEXT NOT NULL CHECK(json_valid(grant_json)),
  proof_json TEXT CHECK(proof_json IS NULL OR json_valid(proof_json)),
  PRIMARY KEY(owner_id,replica_id), UNIQUE(owner_id,grant_id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id),
  FOREIGN KEY(owner_id,replica_id) REFERENCES checkout_storage_replicas(owner_id,id),
  FOREIGN KEY(owner_id,claim_id) REFERENCES checkout_storage_reclaim_claims(owner_id,id)
);
CREATE INDEX checkout_storage_registry_reclaim_physical ON checkout_storage_registry_reclaim_grants(physical_id,digest);
