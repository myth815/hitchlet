BEGIN IMMEDIATE;
CREATE TABLE ticket_tool_mounts (
 allocation_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation > 0),
 tool_id TEXT NOT NULL CHECK(length(tool_id) BETWEEN 1 AND 63 AND tool_id NOT GLOB '*[^a-z0-9-]*' AND substr(tool_id,1,1) GLOB '[a-z]'),
 operation_id TEXT NOT NULL UNIQUE,
 digest TEXT NOT NULL CHECK(length(digest) = 71 AND substr(digest,1,7)='sha256:'),
 created_at_ms INTEGER NOT NULL,
 mounted_at_ms INTEGER,
 PRIMARY KEY(allocation_id,generation,tool_id),
 FOREIGN KEY(allocation_id,generation) REFERENCES allocations(id,generation) ON DELETE CASCADE
) STRICT;
INSERT INTO ticket_tool_mounts(allocation_id,generation,tool_id,operation_id,digest,created_at_ms,mounted_at_ms)
 SELECT allocation_id,generation,'vscode',operation_id,digest,created_at_ms,mounted_at_ms FROM ticket_vscode_mounts;
DROP TABLE ticket_vscode_mounts;
INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(13,'Registered Runtime tool pack mounts',unixepoch('now')*1000);
COMMIT;
