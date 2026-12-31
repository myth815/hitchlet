-- Owner-scoped immutable checkout metadata; actual bytes remain in verified replicas.
CREATE TABLE checkout_storage_versions (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('system','workspace')),
  slot_id TEXT, view_json TEXT NOT NULL, platform_json TEXT, digests_json TEXT NOT NULL,
  charged_bytes INTEGER NOT NULL CHECK(charged_bytes>=0), PRIMARY KEY(owner_id,id)
);
CREATE TABLE checkout_storage_parents (
  owner_id TEXT NOT NULL, child_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  PRIMARY KEY(owner_id,child_id,parent_id),
  FOREIGN KEY(owner_id,child_id) REFERENCES checkout_storage_versions(owner_id,id),
  FOREIGN KEY(owner_id,parent_id) REFERENCES checkout_storage_versions(owner_id,id),
  CHECK(child_id<>parent_id)
);
CREATE INDEX checkout_storage_parent_lookup ON checkout_storage_parents(owner_id,parent_id);
CREATE TABLE checkout_storage_checkouts (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, view_json TEXT NOT NULL,
  PRIMARY KEY(owner_id,id)
);
CREATE TABLE checkout_storage_checkout_disks (
  owner_id TEXT NOT NULL, checkout_id TEXT NOT NULL, slot_key TEXT NOT NULL, version_id TEXT NOT NULL,
  PRIMARY KEY(owner_id,checkout_id,slot_key),
  FOREIGN KEY(owner_id,checkout_id) REFERENCES checkout_storage_checkouts(owner_id,id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id)
);
CREATE TABLE checkout_storage_replicas (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, version_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('local','registry')),
  location_ref TEXT NOT NULL, evidence_json TEXT NOT NULL, PRIMARY KEY(owner_id,id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id)
);
CREATE INDEX checkout_storage_replica_version ON checkout_storage_replicas(owner_id,version_id);
CREATE TABLE checkout_storage_references (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('version','checkout')),
  resource_id TEXT NOT NULL, created_at TEXT NOT NULL, released_at TEXT,
  PRIMARY KEY(owner_id,id)
);
CREATE INDEX checkout_storage_reference_resource ON checkout_storage_references(owner_id,kind,resource_id,released_at);
CREATE TABLE checkout_storage_pins (
  owner_id TEXT NOT NULL, pin_id TEXT NOT NULL, version_id TEXT NOT NULL,
  PRIMARY KEY(owner_id,pin_id,version_id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id)
);
CREATE TABLE checkout_storage_checkpoints (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, checkout_id TEXT NOT NULL,
  authority_id TEXT NOT NULL, native_id TEXT NOT NULL, value_json TEXT NOT NULL,
  charged_bytes INTEGER NOT NULL CHECK(charged_bytes>=0),
  PRIMARY KEY(owner_id,id), UNIQUE(authority_id,native_id),
  FOREIGN KEY(owner_id,checkout_id) REFERENCES checkout_storage_checkouts(owner_id,id)
);
CREATE TABLE checkout_storage_checkpoint_claims (
  authority_id TEXT NOT NULL, native_id TEXT NOT NULL, owner_id TEXT NOT NULL,
  checkout_id TEXT NOT NULL, claim_id TEXT NOT NULL,
  PRIMARY KEY(authority_id,native_id), UNIQUE(owner_id,claim_id),
  FOREIGN KEY(owner_id,checkout_id) REFERENCES checkout_storage_checkouts(owner_id,id)
);
CREATE TABLE checkout_storage_limits(owner_id TEXT PRIMARY KEY, limit_bytes INTEGER CHECK(limit_bytes>=0));
CREATE TABLE checkout_storage_operations (
  owner_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('save','archive','release')),
  idempotency_key TEXT NOT NULL, request_json TEXT NOT NULL, state TEXT NOT NULL,
  reason TEXT, updated_at TEXT NOT NULL, reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0),
  plan_json TEXT, receipt_json TEXT,
  PRIMARY KEY(owner_id,id), UNIQUE(owner_id,kind,idempotency_key),
  CHECK((state='completed' AND kind='save') = (receipt_json IS NOT NULL))
);
CREATE INDEX checkout_storage_operations_usage ON checkout_storage_operations(owner_id,state);
CREATE TABLE checkout_storage_derive_keys (
  owner_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, reference_id TEXT NOT NULL,
  request_json TEXT NOT NULL, PRIMARY KEY(owner_id,idempotency_key),
  FOREIGN KEY(owner_id,reference_id) REFERENCES checkout_storage_references(owner_id,id)
);
-- Physical reclamation remains separate from a logical release. A claimed version
-- may not be repinned, and charge is discharged only after every exact replica
-- disposition has been verified.
CREATE TABLE checkout_storage_reclaim_claims (
  owner_id TEXT NOT NULL, version_id TEXT NOT NULL, id TEXT NOT NULL,
  plan_json TEXT NOT NULL, receipt_json TEXT,
  PRIMARY KEY(owner_id,version_id), UNIQUE(owner_id,id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id)
);
CREATE TABLE checkout_storage_reclaimed_replicas (
  owner_id TEXT NOT NULL, replica_id TEXT NOT NULL, claim_id TEXT NOT NULL,
  evidence_json TEXT NOT NULL, PRIMARY KEY(owner_id,replica_id),
  FOREIGN KEY(owner_id,replica_id) REFERENCES checkout_storage_replicas(owner_id,id)
);
CREATE TABLE checkout_storage_retired_checkpoints (
  owner_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, evidence_json TEXT NOT NULL,
  PRIMARY KEY(owner_id,checkpoint_id),
  FOREIGN KEY(owner_id,checkpoint_id) REFERENCES checkout_storage_checkpoints(owner_id,id)
);

-- A storage-owned operation survives Ticket teardown and never leases tenant access.
CREATE TABLE checkout_storage_native_reclaim_grants (
  owner_id TEXT NOT NULL, target_kind TEXT NOT NULL CHECK(target_kind IN ('version','checkpoint')),
  target_id TEXT NOT NULL, replica_id TEXT NOT NULL, grant_id TEXT NOT NULL,
  grant_json TEXT NOT NULL, proof_json TEXT,
  PRIMARY KEY(owner_id,target_kind,replica_id), UNIQUE(owner_id,grant_id)
);
