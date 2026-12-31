-- Never reinterpret a previously admitted network on a configuration change.
ALTER TABLE managed_networks ADD COLUMN transport TEXT CHECK(transport IN ('route','endpoint'));
ALTER TABLE managed_networks ADD COLUMN endpoint_origin TEXT;
ALTER TABLE managed_networks ADD COLUMN project_group_id TEXT;
ALTER TABLE managed_networks ADD COLUMN project_policy_id TEXT;
UPDATE managed_networks SET transport='route';
DROP TRIGGER managed_network_stop_admission;
DROP TRIGGER managed_network_queued_return;
ALTER TABLE managed_network_members RENAME TO old_network_members;
CREATE TABLE managed_network_members (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  network_id TEXT NOT NULL REFERENCES managed_networks(id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','attaching','attached','detached')),
  address TEXT,
  route_id TEXT,
  endpoint_json TEXT CHECK(endpoint_json IS NULL OR json_valid(endpoint_json)),
  CHECK (state NOT IN ('attaching','attached') OR address IS NOT NULL OR endpoint_json IS NOT NULL),
  CHECK (endpoint_json IS NULL OR route_id IS NULL),
  CHECK (state <> 'attached' OR (address IS NOT NULL AND
    (route_id IS NOT NULL OR json_extract(endpoint_json,'$.peerId') IS NOT NULL)))
) STRICT;

INSERT INTO managed_network_members(ticket_id,network_id,state,address,route_id)
  SELECT ticket_id,network_id,state,address,route_id FROM old_network_members;
DROP TABLE old_network_members;
CREATE INDEX managed_network_members_by_network ON managed_network_members(network_id,state);

-- A routing gateway must never advertise the same active destination for unrelated leases.
CREATE UNIQUE INDEX managed_network_active_address ON managed_network_members(address)
  WHERE state IN ('attaching','attached');

-- No provider work was started for a member still reserved when its Ticket ends.
CREATE TRIGGER managed_network_queued_return
  AFTER UPDATE OF phase ON tickets WHEN NEW.phase='released' AND OLD.phase<>'released'
BEGIN
  UPDATE managed_network_members SET state='detached'
    WHERE ticket_id=NEW.id AND state='reserved';
  UPDATE managed_networks SET state='closing'
    WHERE id=(SELECT network_id FROM managed_network_members WHERE ticket_id=NEW.id)
      AND lifetime='while_in_use' AND state='open'
      AND NOT EXISTS (
        SELECT 1 FROM managed_network_members m WHERE m.network_id=managed_networks.id
          AND m.state<>'detached'
      );
END;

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

PRAGMA user_version = 6;
