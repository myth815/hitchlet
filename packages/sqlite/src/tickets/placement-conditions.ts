import { sqliteCurrentTimeMs } from "../transaction-clock.js";

// These predicates serve both the snapshot explanation and the authoritative atomic reservation.
export const activeCount =
  "(SELECT count(*) FROM tickets WHERE consumer_id=? AND phase IN ('reserved','provisioning','ready','releasing'))";
export const consumerUsage = (column: string) =>
  `(SELECT coalesce(sum(c.${column}),0) FROM capacity_claims c JOIN allocations a ON a.id=c.allocation_id JOIN tickets t ON t.id=a.ticket_id WHERE t.consumer_id=? AND a.purpose='tenant' AND c.state<>'released')`;
export const frozenProfilesAvailable =
  "NOT EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AND NOT EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id)";

// Use the very same quota accounting during the last dispatch check. No capacity is reserved here.
export const wakeDemandSql = `EXISTS(SELECT 1 FROM tickets t JOIN consumers owner ON owner.id=t.consumer_id
 JOIN json_each(operations.result_json,'$.waiting') w ON w.value=t.id
 JOIN nodes waiting_node ON waiting_node.machine_id=operations.machine_id AND waiting_node.id=json_extract(operations.result_json,'$.targets.'||t.id)
 WHERE t.phase='queued' AND t.queue_deadline_ms>max(?,${sqliteCurrentTimeMs}) AND owner.status='active' AND waiting_node.admission='enabled'
 AND json_extract(?, '$.'||t.id)=waiting_node.id
 AND EXISTS(SELECT 1 FROM system_maintenance WHERE paused=0 AND disk_state='healthy' AND recovery_json IS NULL)
 AND ${frozenProfilesAvailable}
 AND ${activeCount.replace("?", "owner.id")}<json_extract(owner.quota_json,'$.maxActiveTickets')
 AND ${consumerUsage("cpu_millis").replace("?", "owner.id")}+t.requested_cpu_millis<=json_extract(owner.quota_json,'$.maxResources.cpuMillis')
 AND ${consumerUsage("memory_mib").replace("?", "owner.id")}+t.requested_memory_mib<=json_extract(owner.quota_json,'$.maxResources.memoryMiB')
 AND ${consumerUsage("scratch_mib").replace("?", "owner.id")}+t.requested_scratch_mib<=json_extract(owner.quota_json,'$.maxResources.scratchMiB'))`;
