BEGIN IMMEDIATE;

UPDATE image_artifacts
SET access_recipe_json = json_set(access_recipe_json, '$.discovery', 'docker-published-port')
WHERE backend_kind = 'docker'
  AND json_extract(access_recipe_json, '$.discovery') = 'portainer-published-port';

INSERT INTO schema_migrations(version, description, applied_at_ms)
VALUES (19, 'Native Docker published-port access recipe', unixepoch('now') * 1000);

COMMIT;
