BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS ticket_tool_unmounts (
 mount_operation_id TEXT PRIMARY KEY,
 operation_id TEXT NOT NULL UNIQUE,
 allocation_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation > 0),
 tool_id TEXT NOT NULL,
 digest TEXT NOT NULL,
 created_at_ms INTEGER NOT NULL,
 unmounted_at_ms INTEGER,
 FOREIGN KEY(allocation_id,generation) REFERENCES allocations(id,generation) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS ticket_tool_unmounts_allocation
 ON ticket_tool_unmounts(allocation_id,generation,tool_id,created_at_ms);
INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(23,'Durable lease tool unmount operations',unixepoch('now')*1000);
COMMIT;
