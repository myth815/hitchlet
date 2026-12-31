-- An uncertain external DELETE owns its exact physical repository until its
-- original Storage reclaim grant has a confirmed durable disposition.
CREATE TABLE checkout_storage_registry_delete_intents (
  owner_id TEXT NOT NULL, grant_id TEXT NOT NULL, physical_id TEXT NOT NULL,
  digest TEXT NOT NULL, grant_json TEXT NOT NULL CHECK(json_valid(grant_json)),
  PRIMARY KEY(owner_id,grant_id),
  FOREIGN KEY(owner_id,grant_id) REFERENCES checkout_storage_registry_reclaim_grants(owner_id,grant_id)
);
CREATE INDEX checkout_storage_registry_delete_physical ON checkout_storage_registry_delete_intents(physical_id,digest);
