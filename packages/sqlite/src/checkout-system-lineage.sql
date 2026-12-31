-- Original accepted image closure is independently retained from the normalized
-- saved system image. Do not append unrelated objects to the derived root proof.
CREATE TABLE checkout_storage_system_lineages (
  owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, version_id TEXT NOT NULL,
  replica_id TEXT NOT NULL, target_ref TEXT NOT NULL, source_ref TEXT NOT NULL,
  prepared_json TEXT NOT NULL CHECK(json_valid(prepared_json)),
  verified_json TEXT CHECK(verified_json IS NULL OR json_valid(verified_json)),
  PRIMARY KEY(owner_id,operation_id,replica_id),
  FOREIGN KEY(owner_id,operation_id) REFERENCES checkout_storage_operations(owner_id,id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id),
  FOREIGN KEY(owner_id,source_ref) REFERENCES checkout_storage_replicas(owner_id,id)
);
