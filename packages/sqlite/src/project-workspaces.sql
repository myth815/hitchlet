-- Retained project volumes live in the same ledger as the Ticket borrowing them.
CREATE TABLE project_workspaces (
  id TEXT PRIMARY KEY,
  consumer_id TEXT NOT NULL REFERENCES consumers(id),
  version_id TEXT NOT NULL,
  ticket_id TEXT UNIQUE REFERENCES tickets(id),
  disposition TEXT NOT NULL CHECK (disposition IN ('save','discard')),
  saved_binding_json TEXT CHECK (saved_binding_json IS NULL OR json_valid(saved_binding_json)),
  CHECK (ticket_id IS NOT NULL OR saved_binding_json IS NOT NULL)
) STRICT;
CREATE INDEX project_workspaces_by_owner ON project_workspaces(consumer_id,ticket_id,id);

-- A stored upper layer changes hands only after the original Ticket is released.
-- A queued restore which never created an allocation gives back the same saved disk.
CREATE TRIGGER project_workspace_on_return AFTER UPDATE OF phase ON tickets
WHEN NEW.phase='released' AND OLD.phase<>'released'
BEGIN
  UPDATE project_workspaces
    SET ticket_id=NULL,
        saved_binding_json=COALESCE(saved_binding_json,(
          SELECT json_object(
            'nodeId', a.node_id,
            'runtimeId', a.runtime_identity_id,
            'directory', json_extract(NEW.accepted_contract_json,'$.workspace.bases."' || a.node_id || '"'),
            'storage', json_extract(NEW.accepted_contract_json,'$.engineStorage."' || a.node_id || '"')
          )
          FROM allocations a WHERE a.ticket_id=NEW.id AND a.purpose='tenant'
        ))
    WHERE ticket_id=NEW.id AND disposition='save'
      AND (saved_binding_json IS NOT NULL OR NEW.cleanup_status='complete'
        AND EXISTS(SELECT 1 FROM allocations a WHERE a.ticket_id=NEW.id AND a.purpose='tenant'));
  DELETE FROM project_workspaces WHERE ticket_id=NEW.id;
END;
PRAGMA user_version = 4;
