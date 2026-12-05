import type { EnvironmentListQuery } from "@hitchlet/contracts";
import type { Storage } from "./index.js";
export type ReadRow = Record<string, string | number | bigint | null>;

const environmentProjection = `SELECT a.id,a.purpose,a.ticket_id,t.consumer_id,t.phase,
  a.generation,a.desired_state,a.observed_state,a.cleanup_status,a.created_at_ms,a.updated_at_ms,
  a.machine_id,a.node_id,a.runtime_identity_id,a.resource_contract_json,t.request_json,
  base.release_requested_at_ms,
  p.id AS pool_id,parent.id AS parent_allocation_id,
  i.name,ia.environment_kind,ia.architecture,ia.guest_os,n.backend_kind,
  l.id AS lease_id,l.generation AS lease_generation,l.version AS lease_version,l.state AS lease_state,
  l.claim_by_ms,l.claimed_at_ms,l.expires_at_ms,l.renew_until_ms,l.revoked_at_ms,
  coalesce(json_extract(resolved.network_binding_json,'$.mode'),json_extract(t.accepted_contract_json,'$.network.mode'),
    (SELECT json_extract(provision.intent_json,'$.infrastructure.network.mode') FROM operations provision
      WHERE a.purpose='infrastructure' AND provision.allocation_id=a.id AND provision.kind='allocation.provision'
        AND provision.generation=a.generation ORDER BY provision.created_at_ms DESC,provision.id LIMIT 1)) AS network_mode,
  o.id AS operation_id,o.kind AS operation_kind,o.state AS operation_state,o.updated_at_ms AS operation_updated_at_ms,
  v.operation_id AS vscode_id,v.digest AS vscode_digest,v.mounted_at_ms AS vscode_mounted_at_ms,
  (SELECT json_group_array(json_object('mountPath',g.mount_path,'mode',g.mode) ORDER BY g.mount_path)
     FROM ticket_storage_grants g WHERE g.ticket_id=t.id) AS storage_grants
  FROM allocations a LEFT JOIN tickets t ON t.id=a.ticket_id
  LEFT JOIN leases l ON l.allocation_id=a.id AND l.generation=a.generation
  JOIN nodes n ON n.id=a.node_id
  JOIN image_artifacts ia ON ia.id=a.image_artifact_id
  JOIN image_versions iv ON iv.id=ia.image_version_id JOIN images i ON i.id=iv.image_id
  LEFT JOIN capacity_pools p ON p.id=(SELECT c.pool_id FROM capacity_claims c WHERE c.allocation_id=a.id ORDER BY c.created_at_ms,c.id LIMIT 1)
  LEFT JOIN allocations parent ON parent.id=p.parent_allocation_id AND parent.purpose='infrastructure'
  LEFT JOIN hyperv_ubuntu_bases base ON base.allocation_id=a.id
  LEFT JOIN resolved_provision_contracts resolved ON resolved.id=a.resolved_provision_contract_id
  LEFT JOIN operations o ON o.id=(SELECT candidate.id FROM operations candidate
    WHERE candidate.allocation_id=a.id AND candidate.generation=a.generation
      AND candidate.control_version=a.control_version
    ORDER BY candidate.updated_at_ms DESC,candidate.id LIMIT 1)
  LEFT JOIN ticket_vscode_mounts v ON v.allocation_id=a.id AND v.generation=a.generation
  WHERE a.purpose IN ('tenant','infrastructure') AND (? IS NULL OR t.consumer_id=?)`;

/** Cohesive parameterized read statements used by application projections. */
export class SQLiteReadStore {
  constructor(private readonly storage: Storage) {}
  ticketPage(
    consumerId: string,
    phase: string | null,
    created: number | null,
    id: string,
    limit: number,
  ) {
    return this.storage.all<ReadRow>(
      `SELECT id,consumer_id,phase,version,image_version_id,terminal_reason,cleanup_status,created_at_ms,updated_at_ms,ready_at_ms,released_at_ms
      FROM tickets WHERE consumer_id=? AND (? IS NULL OR phase=?) AND (? IS NULL OR created_at_ms<? OR (created_at_ms=? AND id>?))
      ORDER BY created_at_ms DESC,id ASC LIMIT ?`,
      [consumerId, phase, phase, created, created, created, id, limit],
    );
  }
  ticketDetail(ticketId: string, consumerId: string | null = null) {
    return this.storage.get<ReadRow>(
      `SELECT t.*, l.id AS lease_id,l.generation AS lease_generation,l.version AS lease_version,l.state AS lease_state,
      l.claim_by_ms,l.claimed_at_ms,l.expires_at_ms,l.renew_until_ms,l.revoked_at_ms,a.id AS environment_id,a.machine_id,a.node_id,a.image_artifact_id,n.backend_kind,ia.architecture,ia.guest_os,
      (SELECT id FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_id,
      (SELECT proposed_version FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_version,
      (SELECT proposed_expires_at_ms FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_expires,
      (SELECT decision_deadline_ms FROM lease_renewals r WHERE r.lease_id=l.id AND r.state='pending') AS renewal_deadline,n.observed_health,n.observed_at_ms,
      (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.provision' ORDER BY o.created_at_ms DESC LIMIT 1) AS execution_mode,
      EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
      EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked,
      (SELECT json_group_array(json_object('managedResourceId',m.id,'kind',m.kind,'retainUntilMs',m.retention_until_ms,'state',m.observed_state)) FROM managed_resources m WHERE m.allocation_id=a.id AND a.cleanup_status='blocked' AND m.observed_state<>'absent' AND m.cleanup_policy<>'keep') AS cleanup_blockers
      FROM tickets t LEFT JOIN leases l ON l.ticket_id=t.id LEFT JOIN allocations a ON a.ticket_id=t.id LEFT JOIN nodes n ON n.id=a.node_id LEFT JOIN image_artifacts ia ON ia.id=a.image_artifact_id
      WHERE t.id=? AND (? IS NULL OR t.consumer_id=?)`,
      [ticketId, consumerId, consumerId],
    );
  }
  /** Lists only owned allocations when a consumer scope is supplied. */
  environmentPage(
    consumerId: string | null,
    filter: EnvironmentListQuery["filter"],
    created: number | null,
    id: string,
    limit: number,
  ): Promise<ReadRow[]> {
    return this.storage.all<ReadRow>(
      `${environmentProjection}
       AND (? IS NULL OR (?='active' AND a.cleanup_status<>'complete') OR ia.environment_kind=?)
       AND (? IS NULL OR a.created_at_ms<? OR (a.created_at_ms=? AND a.id>?))
       ORDER BY a.created_at_ms DESC,a.id ASC LIMIT ?`,
      [
        consumerId,
        consumerId,
        filter ?? null,
        filter ?? null,
        filter ?? null,
        created,
        created,
        created,
        id,
        limit,
      ],
    );
  }
  /** Looks up the exact allocation; historical rows survive native cleanup. */
  environmentDetail(
    id: string,
    consumerId: string | null,
  ): Promise<ReadRow | undefined> {
    return this.storage.get<ReadRow>(`${environmentProjection} AND a.id=?`, [
      consumerId,
      consumerId,
      id,
    ]);
  }
  /** Finds the protected Ticket for a separate management authorization check. */
  environmentTicket(id: string): Promise<ReadRow | undefined> {
    return this.storage.get<ReadRow>(
      "SELECT ticket_id FROM allocations WHERE id=? AND purpose='tenant'",
      [id],
    );
  }
  ticketGrants(ticketId: string) {
    return this.storage.all<ReadRow>(
      "SELECT storage_profile_revision_id FROM ticket_storage_grants WHERE ticket_id=? ORDER BY id",
      [ticketId],
    );
  }
  consumerImageScope(consumerId: string) {
    return this.storage.get<ReadRow>(
      "SELECT authorization_json FROM consumers WHERE id=? AND status='active'",
      [consumerId],
    );
  }
  images(
    consumerId: string,
    imageIds: "all" | readonly string[],
    afterId: string | null,
    limit: number,
  ) {
    if (imageIds !== "all" && imageIds.length === 0) return Promise.resolve([]);
    const scoped =
      imageIds === "all"
        ? "1=1"
        : `i.id IN (${imageIds.map(() => "?").join(",")})`;
    return this.storage.all<ReadRow>(
      `SELECT i.id,i.name,i.description FROM images i WHERE i.status='active' AND (${scoped}) AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?)
      AND EXISTS(SELECT 1 FROM image_versions v WHERE v.image_id=i.id AND v.status='published') AND (? IS NULL OR i.id>?) ORDER BY i.id LIMIT ?`,
      [
        ...(imageIds === "all" ? [] : imageIds),
        consumerId,
        afterId,
        afterId,
        limit,
      ],
    );
  }
  imageVersion(
    versionId: string,
    consumerId: string,
    imageIds: "all" | readonly string[],
  ) {
    if (imageIds !== "all" && !imageIds.length)
      return Promise.resolve(undefined);
    const scoped =
      imageIds === "all"
        ? "1=1"
        : `i.id IN (${imageIds.map(() => "?").join(",")})`;
    return this.storage.get<ReadRow>(
      `SELECT v.id,v.image_id,v.version,v.status,min(a.minimum_cpu_millis) AS minimum_cpu_millis,min(a.minimum_memory_mib) AS minimum_memory_mib,min(a.minimum_scratch_mib) AS minimum_scratch_mib
      FROM image_versions v JOIN images i ON i.id=v.image_id JOIN image_artifacts a ON a.image_version_id=v.id WHERE v.id=? AND v.status='published' AND i.status='active'
      AND (${scoped}) AND (i.owner_consumer_id IS NULL OR i.owner_consumer_id=?) GROUP BY v.id`,
      [versionId, ...(imageIds === "all" ? [] : imageIds), consumerId],
    );
  }
  imageArtifacts(versionId: string) {
    return this.storage.all<ReadRow>(
      "SELECT id,backend_kind,environment_kind,architecture,guest_os,content_digest,access_recipe_json FROM image_artifacts WHERE image_version_id=? ORDER BY id",
      [versionId],
    );
  }
  events(
    consumerId: string,
    after: bigint,
    ticketId: string | null,
    limit: number,
  ) {
    return this.storage.all<ReadRow>(
      `SELECT e.* FROM events e WHERE
      (e.consumer_id=? OR (e.consumer_id IS NULL AND e.aggregate_type='ticket' AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=e.aggregate_id AND t.consumer_id=?)))
      AND e.id>? AND (? IS NULL OR (e.aggregate_type='ticket' AND e.aggregate_id=?)) ORDER BY e.id LIMIT ?`,
      [consumerId, consumerId, after, ticketId, ticketId, limit],
    );
  }
  accessContext(ticketId: string, consumerId: string) {
    return this.storage.get<ReadRow>(
      `SELECT t.phase,t.request_json,l.id AS lease_id,l.generation,l.version AS lease_version,l.state AS lease_state,l.claimed_at_ms,l.expires_at_ms,
      a.desired_state,a.observed_state,a.ownership_json,a.actual_resources_json,a.access_secret_ref,
      (SELECT json_extract(o.intent_json,'$.executionMode') FROM operations o WHERE o.allocation_id=a.id AND o.kind='allocation.provision' ORDER BY o.created_at_ms DESC LIMIT 1) AS execution_mode,
      EXISTS(SELECT 1 FROM profile_grant_revocations r WHERE r.network_profile_revision_id=t.network_profile_revision_id) AS network_revoked,
      EXISTS(SELECT 1 FROM ticket_storage_grants g JOIN profile_grant_revocations r ON r.storage_profile_revision_id=g.storage_profile_revision_id WHERE g.ticket_id=t.id) AS storage_revoked
      FROM tickets t JOIN leases l ON l.ticket_id=t.id JOIN allocations a ON a.id=l.allocation_id
      WHERE t.id=? AND t.consumer_id=?`,
      [ticketId, consumerId],
    );
  }
}
