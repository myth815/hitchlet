import {
  EnvironmentViewSchema,
  type EnvironmentView,
} from "@hitchlet/contracts";
import type {
  EnvironmentReadStore,
  EnvironmentReadRecord,
  EnvironmentPageRequest,
  EnvironmentDetailRequest,
} from "@hitchlet/environments";
import type { Storage } from "./index.js";
import {
  cleanupRunningSql,
  decodeEnvironmentLifecycle,
} from "./environment-lifecycle-facts.js";
import {
  integer,
  isRecord,
  iso,
  json,
  projectLease,
  type ReadRow,
} from "./read-projection.js";

const environmentProjection = `SELECT a.id,a.purpose,a.ticket_id,t.consumer_id,t.phase,
  a.generation,a.control_version,a.desired_state,a.observed_state,a.cleanup_status,a.manifest_complete,
  ${cleanupRunningSql} AS cleanup_running,a.created_at_ms,a.updated_at_ms,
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
  LEFT JOIN ticket_tool_mounts v ON v.allocation_id=a.id AND v.generation=a.generation AND v.tool_id='vscode'
  WHERE a.purpose IN ('tenant','infrastructure')
    AND (? IS NULL OR (t.consumer_id=? AND
      (t.phase IN ('releasing','released') OR (t.phase='ready' AND l.claimed_at_ms IS NOT NULL))))`;

/** Maps SQLite rows to the environment package's read port. */
export class SQLiteEnvironmentReadStore implements EnvironmentReadStore {
  public constructor(private readonly storage: Storage) {}

  public async environmentPage(
    request: EnvironmentPageRequest,
  ): Promise<EnvironmentReadRecord[]> {
    const {
      consumerId,
      filter,
      cursor,
      limit,
      includeTopology,
    }: EnvironmentPageRequest = request;
    const created: number | null = cursor?.createdAt ?? null;
    const rows: ReadRow[] = await this.storage.all<ReadRow>(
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
        cursor?.id ?? "",
        limit,
      ],
    );
    return rows.map(projectEnvironment.bind(undefined, includeTopology));
  }

  public async environmentDetail(
    request: EnvironmentDetailRequest,
  ): Promise<EnvironmentReadRecord | null> {
    const { id, consumerId, includeTopology }: EnvironmentDetailRequest =
      request;
    const row: ReadRow | undefined = await this.storage.get<ReadRow>(
      `${environmentProjection} AND a.id=?`,
      [consumerId, consumerId, id],
    );
    return row ? projectEnvironment(includeTopology, row) : null;
  }

  public async environmentTicket(id: string): Promise<string | null> {
    const row = await this.storage.get<{ readonly ticket_id: unknown }>(
      "SELECT ticket_id FROM allocations WHERE id=? AND purpose='tenant'",
      [id],
    );
    return typeof row?.ticket_id === "string" ? row.ticket_id : null;
  }
}

/** Maps only public allocation facts and omits administrator topology references for tenants. */
function projectEnvironment(
  includeTopology: boolean,
  row: ReadRow,
): EnvironmentReadRecord {
  const contract = EnvironmentViewSchema.shape.resources.safeParse(
    json(row.resource_contract_json),
  );
  const request = json(row.request_json);
  const resources =
    contract.success && contract.data !== null
      ? contract.data
      : EnvironmentViewSchema.shape.resources.parse(
          isRecord(request) ? (request.resources ?? null) : null,
        );
  const mountedAt = iso(row.vscode_mounted_at_ms);
  const view: EnvironmentView = EnvironmentViewSchema.parse({
    id: row.id,
    name: row.name,
    kind: row.purpose,
    environmentType: row.environment_kind,
    ticketId: row.ticket_id,
    ticketConsumerId: row.consumer_id,
    ticketPhase: row.phase,
    parentEnvironmentId: includeTopology ? row.parent_allocation_id : null,
    machineId: row.machine_id,
    nodeId: row.node_id,
    poolId: includeTopology ? row.pool_id : null,
    runtimeId: includeTopology ? row.runtime_identity_id : null,
    provider: row.backend_kind,
    architecture: row.architecture,
    guestOs: row.guest_os,
    generation: integer(row.generation),
    desiredState: row.desired_state,
    observedState: row.observed_state,
    cleanupStatus: row.cleanup_status,
    drainRequested: row.release_requested_at_ms !== null,
    createdAt: iso(row.created_at_ms),
    updatedAt: iso(row.updated_at_ms),
    lease: projectLease(row),
    resources,
    networkMode: row.network_mode,
    latestOperation:
      row.operation_id === null
        ? null
        : {
            id: row.operation_id,
            kind: row.operation_kind,
            state: row.operation_state,
            updatedAt: iso(row.operation_updated_at_ms),
          },
    vsCodeMount:
      row.vscode_id === null
        ? null
        : {
            operationId: row.vscode_id,
            digest: row.vscode_digest,
            mountedAt,
            status:
              row.cleanup_status === "complete"
                ? "released"
                : mountedAt === null
                  ? "pending"
                  : "mounted",
          },
    storage: json(row.storage_grants),
  });
  return { view, lifecycleFacts: decodeEnvironmentLifecycle(row) };
}
