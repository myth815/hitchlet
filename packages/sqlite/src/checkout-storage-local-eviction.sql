-- A local-only replica may retire while its immutable logical version stays
-- retained through a qualified independent portable copy. Native absence is
-- not a logical release and never discharges version bytes.
CREATE TABLE checkout_storage_local_evictions (
  owner_id TEXT NOT NULL, version_id TEXT NOT NULL, replica_id TEXT NOT NULL,
  claim_id TEXT NOT NULL, alternate_json TEXT NOT NULL CHECK(json_valid(alternate_json)),
  grant_json TEXT NOT NULL CHECK(json_valid(grant_json)),
  proof_json TEXT CHECK(proof_json IS NULL OR json_valid(proof_json)),
  PRIMARY KEY(owner_id,replica_id), UNIQUE(owner_id,claim_id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id),
  FOREIGN KEY(owner_id,replica_id) REFERENCES checkout_storage_replicas(owner_id,id)
);
-- Active content reads are controller-epoch scoped; a crashed old controller
-- cannot leave an eternal selection pin. These are not consumer retention refs.
CREATE TABLE checkout_storage_local_content_pins (
  owner_id TEXT NOT NULL, version_id TEXT NOT NULL, read_id TEXT NOT NULL,
  controller_epoch INTEGER NOT NULL,
  PRIMARY KEY(owner_id,read_id,version_id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id)
);
CREATE INDEX checkout_storage_local_content_version ON checkout_storage_local_content_pins(owner_id,version_id,controller_epoch);
