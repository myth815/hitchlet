BEGIN IMMEDIATE;

CREATE TABLE direct_host_enrollments (
  id TEXT PRIMARY KEY,
  display_name TEXT,
  host_identity TEXT UNIQUE,
  attachment_json TEXT CHECK (attachment_json IS NULL OR json_valid(attachment_json)),
  error TEXT CHECK (error = 'ssh_unreachable'),
  machine_id TEXT UNIQUE REFERENCES machines(id),
  snapshot_json TEXT CHECK (snapshot_json IS NULL OR json_valid(snapshot_json))
) STRICT;

INSERT INTO direct_host_enrollments(id,display_name,host_identity,attachment_json,error,machine_id,snapshot_json)
SELECT id,display_name,host_identity,attachment_json,
       CASE WHEN error='ssh_unreachable' THEN error END,machine_id,snapshot_json
FROM host_enrollments;

DROP TABLE host_enrollments;
ALTER TABLE direct_host_enrollments RENAME TO host_enrollments;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (30,'Register hosts directly without invitations',unixepoch('now')*1000);

COMMIT;
