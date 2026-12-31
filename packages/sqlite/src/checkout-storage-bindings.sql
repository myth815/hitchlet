-- One immutable checkout disk selection bound to the original physical reservation.
CREATE TABLE checkout_storage_ticket_bindings (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES consumers(id),
  allocation_id TEXT NOT NULL UNIQUE REFERENCES allocations(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL UNIQUE REFERENCES leases(id) ON DELETE CASCADE,
  provision_operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id) ON DELETE CASCADE,
  binding_json TEXT NOT NULL CHECK(json_valid(binding_json)),
  placement_fence TEXT NOT NULL
);
CREATE TRIGGER checkout_storage_ticket_binding_immutable
BEFORE UPDATE ON checkout_storage_ticket_bindings
BEGIN SELECT RAISE(ABORT, 'Checkout reservation binding is immutable'); END;

-- Native handoff confirmation is separate from committed disk publication.
-- A lost native handoff ACK must retry the original provider operation.
CREATE TABLE checkout_storage_return_confirmations (
  owner_id TEXT NOT NULL,
  save_operation_id TEXT NOT NULL,
  stop_point_id TEXT NOT NULL,
  compute_exit_json TEXT CHECK(compute_exit_json IS NULL OR json_valid(compute_exit_json)),
  released_at_ms INTEGER CHECK(released_at_ms IS NULL OR released_at_ms>0),
  PRIMARY KEY(owner_id,save_operation_id),
  FOREIGN KEY(owner_id,save_operation_id) REFERENCES checkout_storage_operations(owner_id,id)
);

-- Tickets release their original pins only after the established terminal lifecycle.
CREATE TRIGGER checkout_storage_ticket_released
AFTER UPDATE OF phase ON tickets WHEN NEW.phase='released' AND OLD.phase<>'released'
BEGIN
  DELETE FROM checkout_storage_pins WHERE owner_id=NEW.consumer_id AND pin_id=NEW.id;
  UPDATE checkout_storage_return_confirmations SET released_at_ms=NEW.released_at_ms
    WHERE owner_id=NEW.consumer_id AND released_at_ms IS NULL AND NEW.cleanup_status='complete'
      AND EXISTS(SELECT 1 FROM checkout_storage_operations s
        JOIN allocations a ON a.id=json_extract(s.plan_json,'$.fence.allocationId')
        JOIN leases l ON l.id=json_extract(s.plan_json,'$.fence.leaseId') AND l.allocation_id=a.id
        WHERE s.owner_id=checkout_storage_return_confirmations.owner_id
          AND s.id=checkout_storage_return_confirmations.save_operation_id AND s.state='completed'
          AND a.ticket_id=NEW.id AND a.generation=json_extract(s.plan_json,'$.fence.generation')
          AND a.observed_state='absent' AND a.cleanup_status='complete' AND l.state='revoked');
END;

-- Verified immutable native seed for a blank version. Shared seed is not a retained replica or consumer charge.
CREATE TABLE checkout_storage_hyperv_seeds (
  owner_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  runtime_identity_id TEXT NOT NULL,
  native_namespace_id TEXT NOT NULL,
  seed_json TEXT NOT NULL CHECK(json_valid(seed_json)),
  PRIMARY KEY(owner_id,version_id,runtime_identity_id,native_namespace_id),
  FOREIGN KEY(owner_id,version_id) REFERENCES checkout_storage_versions(owner_id,id)
);
