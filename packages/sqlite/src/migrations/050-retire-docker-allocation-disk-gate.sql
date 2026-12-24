-- Keep native disk observations for diagnosis without applying image-store budgets to workload storage.
BEGIN IMMEDIATE;
DROP TRIGGER IF EXISTS allocation_runtime_disk_gate;
INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(50,'Retire the Docker image-store gate on allocation',unixepoch('now')*1000);
COMMIT;
