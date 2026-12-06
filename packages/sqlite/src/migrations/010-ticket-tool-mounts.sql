BEGIN IMMEDIATE;
CREATE TABLE ticket_vscode_mounts (
 allocation_id TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation > 0),
 operation_id TEXT NOT NULL UNIQUE,
 digest TEXT NOT NULL CHECK(length(digest) = 71 AND substr(digest,1,7)='sha256:'),
 created_at_ms INTEGER NOT NULL,
 mounted_at_ms INTEGER,
 PRIMARY KEY(allocation_id,generation),
 FOREIGN KEY(allocation_id,generation) REFERENCES allocations(id,generation) ON DELETE CASCADE
) STRICT;
INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(10,'Runtime verified VS Code tool mounts',unixepoch('now')*1000);
COMMIT;
