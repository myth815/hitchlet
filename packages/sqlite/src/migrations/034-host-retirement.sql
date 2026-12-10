CREATE TABLE host_retirements (
  machine_id TEXT PRIMARY KEY REFERENCES machines(id),
  enrollment_id TEXT NOT NULL UNIQUE REFERENCES host_enrollments(id),
  host_identity TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('normal','force')),
  public_keys_json TEXT NOT NULL CHECK (json_valid(public_keys_json)),
  secret_refs_json TEXT NOT NULL CHECK (json_valid(secret_refs_json)),
  requested_at_ms INTEGER NOT NULL,
  retired_at_ms INTEGER,
  credentials_removed_at_ms INTEGER
) STRICT;
CREATE INDEX host_retirements_identity ON host_retirements(host_identity);

CREATE TRIGGER retiring_machine_cannot_admit BEFORE UPDATE OF admission ON machines
WHEN NEW.admission='enabled' AND EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'retiring machine cannot admit work'); END;

CREATE TRIGGER retiring_machine_cannot_add_node BEFORE INSERT ON nodes
WHEN EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=NEW.machine_id)
BEGIN SELECT RAISE(ABORT,'retiring machine cannot add a node'); END;

CREATE INDEX nodes_runtime_membership ON nodes(runtime_identity_id);
CREATE TRIGGER active_native_runtime_unique BEFORE INSERT ON nodes
WHEN EXISTS(SELECT 1 FROM nodes previous WHERE previous.runtime_identity_id=NEW.runtime_identity_id
  AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=previous.machine_id AND r.retired_at_ms IS NOT NULL))
BEGIN SELECT RAISE(ABORT,'runtime already has an active node'); END;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (34,'Retire managed hosts without releasing unverified resources',unixepoch('now')*1000);
