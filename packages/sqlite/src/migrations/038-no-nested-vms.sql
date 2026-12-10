BEGIN IMMEDIATE;

-- Known guest capacity propagates through descendant allocations and their pools.
-- UNION keeps the ancestry query finite even if a ledger contains a damaged cycle.
CREATE VIEW IF NOT EXISTS pools_with_vm_ancestor AS
WITH RECURSIVE guest_pool(id) AS (
  SELECT pool.id
  FROM capacity_pools pool
  JOIN allocations parent ON parent.id=pool.parent_allocation_id
  JOIN image_artifacts image ON image.id=parent.image_artifact_id
  WHERE image.environment_kind='vm'
  UNION
  SELECT child.id
  FROM guest_pool ancestor
  JOIN nodes node ON node.pool_id=ancestor.id
  JOIN allocations parent ON parent.node_id=node.id
  JOIN capacity_pools child ON child.parent_allocation_id=parent.id
)
SELECT id FROM guest_pool;

-- Existing VMs still use their frozen ownership records to stop and return.
CREATE TRIGGER IF NOT EXISTS vm_allocation_requires_host_capacity BEFORE INSERT ON allocations
WHEN EXISTS(SELECT 1 FROM image_artifacts image WHERE image.id=NEW.image_artifact_id AND image.environment_kind='vm')
  AND EXISTS(SELECT 1 FROM nodes node JOIN pools_with_vm_ancestor guest ON guest.id=node.pool_id WHERE node.id=NEW.node_id)
BEGIN SELECT RAISE(ABORT,'VM allocations cannot use capacity inside a VM'); END;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (38,'Prevent new VM allocations in existing VM trees',unixepoch('now')*1000);

COMMIT;
