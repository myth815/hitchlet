-- Durable independently fenced replica claims. The group keeps the existing
-- operation pin until every planned target has independent receiver evidence.
CREATE TABLE checkout_storage_archive_targets (
  owner_id TEXT NOT NULL, operation_id TEXT NOT NULL, version_id TEXT NOT NULL,
  replica_id TEXT NOT NULL, source_ref TEXT NOT NULL, target_ref TEXT NOT NULL,
  target_json TEXT NOT NULL, proof_json TEXT,
  claim_id TEXT, claim_until_ms INTEGER, retry_at_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(owner_id,operation_id,replica_id),
  UNIQUE(owner_id,operation_id,version_id),
  FOREIGN KEY(owner_id,operation_id) REFERENCES checkout_storage_operations(owner_id,id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id),
  FOREIGN KEY(owner_id,source_ref) REFERENCES checkout_storage_replicas(owner_id,id),
  CHECK((claim_id IS NULL) = (claim_until_ms IS NULL)),
  CHECK(proof_json IS NULL OR claim_id IS NULL)
);
CREATE INDEX checkout_storage_archive_due ON checkout_storage_archive_targets(proof_json,retry_at_ms,claim_until_ms);
