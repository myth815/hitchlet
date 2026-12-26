CREATE TABLE managed_networks (
  id TEXT PRIMARY KEY,
  owner_consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  lifetime TEXT NOT NULL CHECK (lifetime IN ('while_in_use','persistent')),
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','closing','closed')),
  gateway_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  upstream_id TEXT,
  native_attempts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(native_attempts_json)),
  created_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE managed_network_members (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  network_id TEXT NOT NULL REFERENCES managed_networks(id) ON DELETE RESTRICT,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','attaching','attached','detached')),
  address TEXT,
  route_id TEXT,
  CHECK (state NOT IN ('attaching','attached') OR address IS NOT NULL),
  CHECK (state <> 'attached' OR route_id IS NOT NULL)
) STRICT;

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

PRAGMA user_version = 3;
