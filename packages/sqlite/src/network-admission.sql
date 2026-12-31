-- Preserve every existing gateway binding and its owner-only contract.
-- A stopped project still owns its active routes until detach is confirmed.
ALTER TABLE managed_networks ADD COLUMN admission TEXT NOT NULL DEFAULT 'owner'
  CHECK (admission='owner' OR (lifetime='while_in_use' AND admission IN ('project','stopped')));

CREATE TRIGGER managed_network_stop_admission
  AFTER UPDATE OF phase ON tickets
  WHEN NEW.phase IN ('releasing','released') AND OLD.phase NOT IN ('releasing','released')
BEGIN
  UPDATE managed_networks SET admission='stopped'
    WHERE id=(SELECT network_id FROM managed_network_members WHERE ticket_id=NEW.id)
      AND admission='project'
      AND NOT EXISTS (
        SELECT 1 FROM managed_network_members m JOIN tickets t ON t.id=m.ticket_id
        WHERE m.network_id=managed_networks.id AND m.state<>'detached'
          AND t.phase IN ('queued','reserved','provisioning','ready')
      );
END;

PRAGMA user_version = 5;
