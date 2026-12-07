BEGIN IMMEDIATE;

CREATE TABLE hitchlet_ticket_relations (
  ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  root_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  parent_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE RESTRICT,
  issuer_consumer_id TEXT NOT NULL REFERENCES consumers(id) ON DELETE RESTRICT,
  authority_until_ms INTEGER NOT NULL CHECK(authority_until_ms > 0),
  request_key TEXT NOT NULL CHECK(length(request_key) BETWEEN 1 AND 200),
  request_hash TEXT NOT NULL CHECK(length(request_hash) = 64),
  UNIQUE(parent_ticket_id,issuer_consumer_id,request_key),
  CHECK(ticket_id <> parent_ticket_id AND ticket_id <> root_ticket_id)
) STRICT;
CREATE INDEX hitchlet_ticket_relations_parent ON hitchlet_ticket_relations(parent_ticket_id,ticket_id);
CREATE INDEX hitchlet_ticket_relations_root ON hitchlet_ticket_relations(root_ticket_id,ticket_id);
CREATE TRIGGER hitchlet_ticket_delegation_immutable
BEFORE UPDATE ON hitchlet_ticket_relations
BEGIN SELECT RAISE(ABORT,'Immutable Ticket delegation'); END;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(12,'Foundation Ticket delegation relationships',unixepoch('now')*1000);
COMMIT;
