BEGIN IMMEDIATE;

-- A legacy shared host used a specific physical ceiling for its manual nodes.
-- Preserve that amount as a node's root budget, with no admission mode.
UPDATE nodes SET config_json=json_set(config_json,'$.rootCapacityLimit',json(
  (SELECT json_extract(m.management_json,'$.humanUsePolicy.attendedMaximum') FROM machines m WHERE m.id=nodes.machine_id)))
WHERE json_extract(capabilities_json,'$.admissionMode')='constant_online_manual_inventory'
  AND EXISTS(SELECT 1 FROM machines m WHERE m.id=nodes.machine_id
    AND json_type(m.management_json,'$.humanUsePolicy.attendedMaximum')='object'
    AND json_extract(m.management_json,'$.humanUsePolicy.attendedMaximum')<>json_extract(m.management_json,'$.humanUsePolicy.unattendedMaximum'));

UPDATE nodes SET config_json=json_remove(config_json,'$.admissionMode'),
  capabilities_json=json_remove(capabilities_json,'$.admissionMode')
WHERE json_type(config_json,'$.admissionMode') IS NOT NULL
  OR json_type(capabilities_json,'$.admissionMode') IS NOT NULL;

UPDATE machines SET management_json=json_set(json_remove(management_json,'$.humanUsePolicy'),'$.budget',
  json_object(
    'maximum',json_extract(management_json,'$.humanUsePolicy.unattendedMaximum'),
    'attendedMaximum',json_extract(management_json,'$.humanUsePolicy.attendedMaximum'),
    'blockWhileInUse',json(CASE json_extract(management_json,'$.humanUsePolicy.admissionDuringInteraction')
      WHEN 'block_new' THEN 'true' ELSE 'false' END)))
WHERE json_type(management_json,'$.humanUsePolicy.unattendedMaximum')='object'
  AND json_type(management_json,'$.humanUsePolicy.attendedMaximum')='object';
UPDATE machines SET management_json=json_remove(management_json,'$.humanUsePolicy')
WHERE json_type(management_json,'$.humanUsePolicy') IS NOT NULL;

UPDATE machines SET management_json=json_set(management_json,'$.deviceBindingRequired',json('true'))
WHERE EXISTS(SELECT 1 FROM agents a WHERE a.machine_id=machines.id AND a.kind='host')
  AND NOT EXISTS(SELECT 1 FROM host_enrollments e WHERE e.machine_id=machines.id AND e.device_credential_hash IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.machine_id=machines.id);

DROP TABLE IF EXISTS machine_snapshots;
DELETE FROM agent_boots WHERE agent_id IN (SELECT id FROM agents WHERE kind='host');
DELETE FROM agents WHERE kind='host'
  AND NOT EXISTS(SELECT 1 FROM agent_commands c WHERE c.agent_id=agents.id)
  AND NOT EXISTS(SELECT 1 FROM agent_receipts r WHERE r.agent_id=agents.id);
UPDATE agents SET status='disabled',credential_hash=lower(hex(randomblob(32))),host_identity=NULL,
  enrollment_hash=NULL,enrollment_expires_at_ms=NULL,enrollment_consumed=1,last_seen_at_ms=NULL,
  current_boot_id=NULL,accepted_controller_epoch=0 WHERE kind='host';

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(45,'Retire Host observation and preserve explicit device budgets',unixepoch('now')*1000);
COMMIT;
