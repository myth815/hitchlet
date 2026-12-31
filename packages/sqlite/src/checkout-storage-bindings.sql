-- One immutable checkout disk selection bound to the original physical reservation.
CREATE TABLE checkout_storage_ticket_bindings (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id),
  owner_id TEXT NOT NULL REFERENCES consumers(id),
  allocation_id TEXT NOT NULL UNIQUE REFERENCES allocations(id),
  lease_id TEXT NOT NULL UNIQUE REFERENCES leases(id),
  provision_operation_id TEXT NOT NULL UNIQUE REFERENCES operations(id),
  binding_json TEXT NOT NULL CHECK(json_valid(binding_json)),
  placement_fence TEXT NOT NULL
);
CREATE TRIGGER checkout_storage_ticket_binding_immutable
BEFORE UPDATE ON checkout_storage_ticket_bindings
BEGIN SELECT RAISE(ABORT, 'Checkout reservation binding is immutable'); END;
