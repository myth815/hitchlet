BEGIN IMMEDIATE;

DROP TRIGGER child_pool_requires_infrastructure_insert;
DROP TRIGGER child_pool_requires_infrastructure_update;

CREATE TRIGGER child_pool_requires_infrastructure_insert BEFORE INSERT ON capacity_pools
WHEN NEW.parent_allocation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM allocations a JOIN image_artifacts i ON i.id=a.image_artifact_id
  WHERE a.id=NEW.parent_allocation_id AND i.environment_kind='vm'
    AND (a.purpose='infrastructure' OR EXISTS(
      SELECT 1 FROM tickets t WHERE t.id=a.ticket_id AND t.consumer_id='32d0756d-34ee-42e3-96bb-467871be0f01')))
BEGIN SELECT RAISE(ABORT,'child pool requires a platform VM'); END;

CREATE TRIGGER child_pool_requires_infrastructure_update BEFORE UPDATE OF parent_allocation_id ON capacity_pools
WHEN NEW.parent_allocation_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM allocations a JOIN image_artifacts i ON i.id=a.image_artifact_id
  WHERE a.id=NEW.parent_allocation_id AND i.environment_kind='vm'
    AND (a.purpose='infrastructure' OR EXISTS(
      SELECT 1 FROM tickets t WHERE t.id=a.ticket_id AND t.consumer_id='32d0756d-34ee-42e3-96bb-467871be0f01')))
BEGIN SELECT RAISE(ABORT,'child pool requires a platform VM'); END;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES(17,'Hitchlet Consumer ownership of managed Hyper-V environments',unixepoch('now')*1000);
COMMIT;
