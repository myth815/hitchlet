BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS engine_installations (
  runtime_identity_id TEXT NOT NULL REFERENCES runtime_identities(id) ON DELETE CASCADE,
  enrollment_id TEXT NOT NULL REFERENCES host_enrollments(id) ON DELETE CASCADE,
  installed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (runtime_identity_id, enrollment_id)
) STRICT;

INSERT OR IGNORE INTO engine_installations(runtime_identity_id,enrollment_id,installed_at_ms)
SELECT r.verified_runtime_identity_id,e.id,min(r.verified_at_ms)
FROM provider_connection_revisions r
JOIN host_enrollments e ON e.id=r.provider_endpoint_id
WHERE json_extract(r.config_json,'$.transport')='device'
  AND json_extract(r.config_json,'$.ownership')='managed'
  AND r.verified_runtime_identity_id IS NOT NULL AND r.verified_at_ms IS NOT NULL
GROUP BY r.verified_runtime_identity_id,e.id;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (37,'Track engine installation ownership independently of transport',unixepoch('now')*1000);

COMMIT;
