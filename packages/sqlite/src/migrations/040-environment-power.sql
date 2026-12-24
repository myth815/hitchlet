BEGIN IMMEDIATE;

DROP INDEX machine_plug_binding_id;
DROP INDEX machine_plug_device_id;
DROP INDEX machine_plug_mac;
DROP INDEX machine_active_power_intent;

ALTER TABLE host_enrollments ADD COLUMN device_boot_id TEXT;
ALTER TABLE host_enrollments ADD COLUMN device_boot_seen_at_ms INTEGER;
ALTER TABLE host_enrollments ADD COLUMN device_presence TEXT NOT NULL DEFAULT 'unknown'
 CHECK(device_presence IN ('present','absent','unknown'));

ALTER TABLE machines ADD COLUMN energy_settings_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(energy_settings_json));
ALTER TABLE machines ADD COLUMN energy_idle_since_ms INTEGER;
ALTER TABLE machines ADD COLUMN power_stop_reason TEXT CHECK(power_stop_reason IN ('manual','energy'));
ALTER TABLE machines ADD COLUMN power_review_id TEXT REFERENCES operations(id);

-- Preserve the original operation and native evidence. An operator handoff could be
-- recorded as cancelled even though the host had not confirmed the abort.
UPDATE machines SET power_review_id=(
 SELECT o.id FROM operations o WHERE o.machine_id=machines.id AND o.kind='power.execution'
 AND (o.state IN ('planned','running','unknown') OR
   (json_extract(o.result_json,'$.phase')='manual' AND NOT EXISTS(
    SELECT 1 FROM operations next WHERE next.machine_id=o.machine_id AND next.kind=o.kind
    AND next.state='succeeded' AND next.created_at_ms>o.updated_at_ms)))
 ORDER BY o.updated_at_ms DESC LIMIT 1
);
UPDATE operations SET state='cancelled',owner_token=NULL,locked_until_ms=NULL,version=version+1,
 updated_at_ms=max(updated_at_ms,unixepoch('now')*1000)
 WHERE kind='power.dry-run' AND state IN ('planned','running','unknown');

DELETE FROM policies WHERE kind='machine' AND json_extract(config_json,'$.dryRun')=1
 AND EXISTS(SELECT 1 FROM machines m WHERE policies.id='power:'||m.id AND policies.name='Power policy '||m.id AND m.power_review_id IS NULL)
 AND NOT EXISTS(SELECT 1 FROM consumers c WHERE c.policy_id=policies.id)
 AND NOT EXISTS(SELECT 1 FROM machines m WHERE m.policy_id=policies.id);
UPDATE machines SET capabilities_json=json_remove(capabilities_json,'$.power'),
 management_json=json_remove(management_json,'$.smartPlugBinding')
 WHERE power_review_id IS NULL AND (json_type(capabilities_json,'$.power') IS NOT NULL
 OR json_type(management_json,'$.smartPlugBinding') IS NOT NULL);

CREATE UNIQUE INDEX energy_meter_identity ON machines(json_extract(energy_settings_json,'$.plug.deviceId'))
 WHERE json_extract(energy_settings_json,'$.plug.deviceId') IS NOT NULL;
CREATE UNIQUE INDEX environment_power_active ON operations(machine_id)
 WHERE kind='environment.power' AND state IN ('planned','running','unknown');
CREATE UNIQUE INDEX allocation_power_active ON operations(allocation_id)
 WHERE kind='environment.power' AND state IN ('planned','running','unknown');
CREATE TABLE power_samples(
 machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
 device_id TEXT NOT NULL, at_ms INTEGER NOT NULL, watts REAL CHECK(watts IS NULL OR watts>=0),
 PRIMARY KEY(machine_id,at_ms)
) STRICT;
CREATE INDEX power_sample_retention ON power_samples(at_ms);
-- Brief work or holds entirely between policy ticks also break continuous idle.
CREATE TRIGGER reset_idle_on_claim AFTER INSERT ON capacity_claims WHEN NEW.state<>'released'
BEGIN UPDATE machines SET energy_idle_since_ms=NULL WHERE id=(SELECT machine_id FROM capacity_pools WHERE id=NEW.pool_id); END;
CREATE TRIGGER reset_idle_on_hold AFTER INSERT ON holds
BEGIN UPDATE machines SET energy_idle_since_ms=NULL WHERE id=NEW.machine_id; END;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (40,'Environment power, device boot and interactive presence',unixepoch('now')*1000);
COMMIT;
