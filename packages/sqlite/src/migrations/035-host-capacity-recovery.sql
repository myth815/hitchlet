BEGIN IMMEDIATE;

ALTER TABLE host_enrollments ADD COLUMN recovery_cpu_millis INTEGER CHECK (recovery_cpu_millis>=0);
ALTER TABLE host_enrollments ADD COLUMN recovery_memory_mib INTEGER CHECK (recovery_memory_mib>=0);

-- Schema 34 already deducted outstanding physical claims at enrollment. Use
-- the recorded inventory to bound what can be restored to existing pools.
WITH outstanding AS (
  SELECT r.host_identity,sum(c.cpu_millis) AS cpu,sum(c.memory_mib) AS memory
  FROM host_retirements r
  JOIN capacity_pools p ON p.machine_id=r.machine_id AND p.parent_allocation_id IS NULL
  JOIN capacity_claims c ON c.pool_id=p.id AND c.state<>'released'
  WHERE r.retired_at_ms IS NOT NULL
  GROUP BY r.host_identity
)
UPDATE host_enrollments AS e
SET recovery_cpu_millis=min(1000*json_extract(e.snapshot_json,'$.logicalCpu'),p.total_cpu_millis+outstanding.cpu),
    recovery_memory_mib=min(json_extract(e.snapshot_json,'$.memoryMiB'),p.total_memory_mib+outstanding.memory)
FROM outstanding JOIN capacity_pools p ON p.parent_allocation_id IS NULL
WHERE e.host_identity=outstanding.host_identity AND e.machine_id=p.machine_id;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (35,'Restore recovered host capacity when quarantined claims are verified absent',unixepoch('now')*1000);

COMMIT;
