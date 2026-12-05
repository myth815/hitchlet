BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS foundation_ticket_ledgers (
 id TEXT PRIMARY KEY NOT NULL,
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 snapshot_json TEXT NOT NULL CHECK(
   json_valid(snapshot_json)
   AND json_type(snapshot_json,'$.revision') IS 'integer'
   AND json_extract(snapshot_json,'$.revision')=revision
   AND json_type(snapshot_json,'$.tickets') IS 'array'
   AND json_type(snapshot_json,'$.commands') IS 'array'
   AND json_array_length(snapshot_json,'$.commands')=revision
 )
) STRICT;
INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(9,'Foundation resource contract ledgers',unixepoch('now')*1000);
COMMIT;
