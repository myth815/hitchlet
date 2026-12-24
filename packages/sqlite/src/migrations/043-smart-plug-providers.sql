BEGIN IMMEDIATE;

-- No row means follow the site's current interfaces, including after a Docker network change.
CREATE TABLE private_cloud_scan_settings(
 site_id TEXT PRIMARY KEY,
 subnets_json TEXT NOT NULL CHECK(json_valid(subnets_json) AND json_array_length(subnets_json)>0)
) STRICT;

-- v42 knew one provider only. Retain peripheral and binding IDs, secret references,
-- observations and outstanding operation evidence. A pending record has no verified model.
CREATE TABLE scoped_smart_plugs(
 peripheral_id TEXT PRIMARY KEY, site_id TEXT NOT NULL, provider TEXT NOT NULL, device_id TEXT NOT NULL,
 name TEXT NOT NULL, address TEXT, fingerprint TEXT, secret_ref TEXT, model TEXT,
 metered INTEGER CHECK(metered IN (0,1)),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','offline','mismatch','relayOnly')),
 last_seen INTEGER, is_on INTEGER CHECK(is_on IN (0,1)), watts REAL CHECK(watts>=0),
 revision INTEGER NOT NULL DEFAULT 1, checked_at INTEGER NOT NULL DEFAULT 0,
 UNIQUE(provider,device_id)
) STRICT;
INSERT INTO scoped_smart_plugs
 SELECT peripheral_id,site_id,'xiaomi',device_id,name,address,mac,secret_ref,
 CASE WHEN last_seen IS NOT NULL THEN 'cuco.plug.v3' END,
 CASE WHEN last_seen IS NOT NULL THEN 1 END,
 status,last_seen,is_on,watts,revision,checked_at FROM smart_plugs;
CREATE TABLE scoped_plug_bindings(
 binding_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL UNIQUE REFERENCES machines(id),
 peripheral_id TEXT NOT NULL UNIQUE REFERENCES scoped_smart_plugs(peripheral_id)
) STRICT;
INSERT INTO scoped_plug_bindings SELECT binding_id,machine_id,peripheral_id FROM machine_plug_bindings;
DROP TABLE machine_plug_bindings;
DROP TABLE smart_plugs;
ALTER TABLE scoped_smart_plugs RENAME TO smart_plugs;
ALTER TABLE scoped_plug_bindings RENAME TO machine_plug_bindings;

INSERT INTO schema_migrations(version,description,applied_at_ms)
 VALUES(43,'Site discovery subnets and provider-scoped smart plugs',unixepoch('now')*1000);
COMMIT;
