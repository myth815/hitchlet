BEGIN IMMEDIATE;

-- Only a checked declaration was affirmative. The old default did not
-- distinguish an unreadable setting from an explicit power-off policy.
UPDATE machines SET energy_settings_json=json_set(
  json_remove(energy_settings_json,'$.acAutoStart'),
  '$.acRecoveryFallback',CASE WHEN json_extract(energy_settings_json,'$.acAutoStart')=1 THEN 'always' END
) WHERE json_type(energy_settings_json,'$.acAutoStart') IS NOT NULL;

INSERT INTO schema_migrations(version,description,applied_at_ms)
 VALUES(44,'Separate AC recovery declarations from device observations',unixepoch('now')*1000);
COMMIT;
