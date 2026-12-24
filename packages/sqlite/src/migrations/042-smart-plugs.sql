BEGIN IMMEDIATE;

CREATE TABLE smart_plugs(
 peripheral_id TEXT PRIMARY KEY, site_id TEXT NOT NULL, device_id TEXT NOT NULL UNIQUE,
 name TEXT NOT NULL, address TEXT, mac TEXT, secret_ref TEXT,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','offline','mismatch','relayOnly')),
 last_seen INTEGER, is_on INTEGER CHECK(is_on IN (0,1)), watts REAL CHECK(watts>=0),
 revision INTEGER NOT NULL DEFAULT 1, checked_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE machine_plug_bindings(
 binding_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL UNIQUE REFERENCES machines(id),
 peripheral_id TEXT NOT NULL UNIQUE REFERENCES smart_plugs(peripheral_id)
) STRICT;
CREATE TABLE plug_secret_cleanup(secret_ref TEXT PRIMARY KEY) STRICT;
ALTER TABLE power_samples ADD COLUMN binding_id TEXT;
INSERT INTO smart_plugs(peripheral_id,site_id,device_id,name,address,secret_ref)
 SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),site_id,json_extract(energy_settings_json,'$.plug.deviceId'),
 '小米插座 '||substr(json_extract(energy_settings_json,'$.plug.deviceId'),-4),
 json_extract(energy_settings_json,'$.plug.address'),json_extract(energy_settings_json,'$.secretRef')
 FROM machines WHERE json_extract(energy_settings_json,'$.plug.deviceId') IS NOT NULL;
INSERT INTO machine_plug_bindings(binding_id,machine_id,peripheral_id)
 SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),m.id,p.peripheral_id FROM machines m JOIN smart_plugs p
 ON p.device_id=json_extract(m.energy_settings_json,'$.plug.deviceId');

-- Freeze only a provable target for interrupted cuts. Never assign old samples to a new binding.
UPDATE operations AS o SET result_json=json_set(o.result_json,'$.plugBindingId',b.binding_id,'$.plugDid',p.device_id)
 FROM machine_plug_bindings b JOIN smart_plugs p USING(peripheral_id)
 WHERE o.machine_id=b.machine_id AND o.kind='environment.power' AND o.state IN ('running','unknown')
 AND (json_extract(o.intent_json,'$.binding.plug.deviceId')=p.device_id OR
 (o.step_key='wake' AND json_extract(o.intent_json,'$.origin')='demand'));
DROP INDEX energy_meter_identity;
UPDATE machines SET energy_settings_json=json_remove(
 json_set(energy_settings_json,'$.acAutoStart',json(CASE WHEN json_extract(energy_settings_json,'$.plug.acAutoStart') THEN 'true' ELSE 'false' END)),
 '$.plug','$.secretRef') WHERE json_type(energy_settings_json,'$.plug') IS NOT NULL;

INSERT INTO schema_migrations(version,description,applied_at_ms)
 VALUES(42,'Independent smart plugs and versioned dedicated bindings',unixepoch('now')*1000);
COMMIT;
