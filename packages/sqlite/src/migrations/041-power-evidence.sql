BEGIN IMMEDIATE;

-- Keep the inventory timestamp for display. Only a report from after a confirmed
-- cut can count toward availability, presence, or an automatic power decision.
ALTER TABLE host_enrollments ADD COLUMN device_cut_at_ms INTEGER;
ALTER TABLE host_enrollments ADD COLUMN device_cut_boot_id TEXT;
ALTER TABLE host_enrollments ADD COLUMN device_live_seen_at_ms INTEGER
 GENERATED ALWAYS AS (CASE WHEN device_cut_at_ms IS NULL OR device_last_seen_at_ms>device_cut_at_ms
 THEN device_last_seen_at_ms END) VIRTUAL;

-- A v40 relay cycle that read back OFF and then ON finished at stage 'unknown'.
-- Do not invalidate a boot already observed after the cycle.
UPDATE host_enrollments AS e
 SET device_cut_at_ms=max(coalesce(e.device_last_seen_at_ms,0),unixepoch('now')*1000),
     device_cut_boot_id=e.device_boot_id
 WHERE EXISTS(SELECT 1 FROM machines m WHERE m.id=e.machine_id AND m.power_lifecycle='off_confirmed')
 OR EXISTS(SELECT 1 FROM operations o WHERE o.machine_id=e.machine_id
    AND o.kind='environment.power' AND o.state='succeeded' AND o.step_key IN ('forceShutdown','forceRestart')
    AND json_extract(o.result_json,'$.stage') IN ('off','unknown')
    AND (json_extract(o.intent_json,'$.boot')=e.device_boot_id OR
         (e.device_boot_id IS NULL AND e.device_last_seen_at_ms<=o.updated_at_ms)));

-- Old automatic cycles were already 'running' while just counting idle time.
-- Preserve the original JSON for audit, including when another cycle needs review.
UPDATE operations SET state='cancelled',owner_token=NULL,locked_until_ms=NULL,
 version=version+1,updated_at_ms=max(updated_at_ms,unixepoch('now')*1000)
 WHERE kind='power.execution' AND state IN ('planned','running','unknown')
 AND json_extract(result_json,'$.phase')='idle'
 AND json_extract(result_json,'$.token') IS NULL
 AND json_extract(result_json,'$.acceptedReceiptId') IS NULL
 AND json_extract(result_json,'$.acceptedAtMs') IS NULL
 AND NOT EXISTS(SELECT 1 FROM agent_commands c WHERE c.operation_id=operations.id)
 AND NOT EXISTS(SELECT 1 FROM machines m WHERE m.id=operations.machine_id
   AND (m.power_transition_id=operations.id OR m.power_cycle_id=operations.id OR m.shutdown_operation_id=operations.id));

CREATE TEMP TABLE released_timers AS
 SELECT m.id FROM machines m JOIN operations o ON o.id=m.power_review_id
 WHERE o.kind='power.execution' AND o.state='cancelled' AND json_extract(o.result_json,'$.phase')='idle';

UPDATE machines SET power_review_id=(
 SELECT o.id FROM operations o WHERE o.machine_id=machines.id AND o.kind='power.execution'
 AND (o.state IN ('planned','running','unknown') OR
   (json_extract(o.result_json,'$.phase')='manual' AND NOT EXISTS(
    SELECT 1 FROM operations next WHERE next.machine_id=o.machine_id AND next.kind=o.kind
    AND next.state='succeeded' AND next.created_at_ms>o.updated_at_ms)))
 ORDER BY o.updated_at_ms DESC LIMIT 1
) WHERE id IN released_timers;

DELETE FROM policies WHERE kind='machine' AND json_extract(config_json,'$.dryRun')=1
 AND EXISTS(SELECT 1 FROM machines m WHERE m.id IN released_timers AND policies.id='power:'||m.id
    AND policies.name='Power policy '||m.id AND m.power_review_id IS NULL)
 AND NOT EXISTS(SELECT 1 FROM consumers c WHERE c.policy_id=policies.id)
 AND NOT EXISTS(SELECT 1 FROM machines m WHERE m.policy_id=policies.id);
UPDATE machines SET capabilities_json=json_remove(capabilities_json,'$.power'),
 management_json=json_remove(management_json,'$.smartPlugBinding')
 WHERE id IN released_timers AND power_review_id IS NULL;
DROP TABLE released_timers;

INSERT INTO schema_migrations(version,description,applied_at_ms)
VALUES (41,'Invalidate pre-cut reports and retire unissued legacy timers',unixepoch('now')*1000);
COMMIT;
