import { createHash } from "node:crypto";
import { deviceSyncTimeoutMs } from "@hitchlet/inventory";
import {
  activeLeaseUseSql,
  currentLeaseAuthoritySql,
} from "./lease-access-read-store.js";
import {
  ManagedNetworkViewSchema,
  type ManagedNetworkView,
} from "@hitchlet/contracts";
import type {
  ManagedNetwork,
  ManagedNetworkStore,
  ProjectZone,
  DirectoryResourceId,
  LivePublication,
  EndpointBinding,
  NetworkMember,
  NetworkAccess,
} from "@hitchlet/resources/managed-network";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import type { Storage } from "./index.js";
import { sqliteCurrentTimeMs } from "./transaction-clock.js";
import type { Statement } from "./protocol.js";

type Row = Record<string, string | null>;
const members = `SELECT t.consumer_id,t.phase AS ticket_phase,m.ticket_id,m.state AS member_state,m.address,m.route_id,m.endpoint_json,json_extract(t.request_json,'$.projectServices') AS declared_services,json_extract(t.accepted_contract_json,'$.network.exit') AS exit_name,json_extract(t.accepted_contract_json,'$.exitFingerprint') AS exit_fingerprint,
   CASE WHEN a.id IS NOT NULL THEN ${placementTransport("a.node_id")} END AS planned_transport,n.* FROM managed_network_members m JOIN tickets t ON t.id=m.ticket_id JOIN managed_networks n ON n.id=m.network_id
   LEFT JOIN allocations a ON a.ticket_id=t.id AND a.purpose='tenant'`;

function activeEndpoint(authority: string): string {
  return `n.transport='endpoint' AND n.admission='project'
      AND n.state='open' AND a.desired_state='present'
      AND ((json_extract(m.endpoint_json,'$.isolated') IS NULL AND json_extract(m.endpoint_json,'$.guest') IS NULL) OR t.phase<>'ready' OR EXISTS(
        SELECT 1 FROM leases l WHERE l.allocation_id=a.id AND l.generation=a.generation AND ${authority}))
      AND m.state IN ('attaching','attached') AND (t.phase='ready' OR (t.phase='provisioning' AND (t.provision_deadline_ms IS NULL OR t.provision_deadline_ms>${sqliteCurrentTimeMs})))`;
}

function view(row: Row): ManagedNetworkView {
  return ManagedNetworkViewSchema.parse({
    id: row.id,
    name: row.name,
    lifetime: row.lifetime,
    state: row.state,
    ...(row.admission === "project" && row.state === "open"
      ? { shareable: true }
      : {}),
  });
}

function listing(
  row: Row,
): ManagedNetworkView & Pick<ManagedNetwork, "transport"> {
  return {
    ...view(row),
    ...(row.transport === "route" || row.transport === "endpoint"
      ? { transport: row.transport }
      : {}),
  };
}

function network(row: Row): ManagedNetwork {
  return {
    ...listing(row),
    ownerId: String(row.owner_consumer_id),
    access: {
      gatewayId: String(row.gateway_id),
      groupId: String(row.group_id),
    },
    upstreamId: row.upstream_id ?? null,
    ...(row.endpoint_origin ? { endpointOrigin: row.endpoint_origin } : {}),
    ...(row.project_group_id ? { projectGroupId: row.project_group_id } : {}),
    ...(row.project_policy_id
      ? { projectPolicyId: row.project_policy_id }
      : {}),
    ...(JSON.parse(row.native_attempts_json ?? "{}").directory
      ? { zone: JSON.parse(row.native_attempts_json ?? "{}").directory }
      : {}),
    attempted: Object.entries(JSON.parse(row.native_attempts_json ?? "{}"))
      .filter(([, v]) => v === 1)
      .map(([k]) => k),
  };
}

// The first allocation commits to a transport before an endpoint adapter can
// claim a port or a route. Legacy contracts have no placement hint.
function placementTransport(node: string, route = "n.transport='route'") {
  return `CASE WHEN json_extract(t.request_json,'$.kind')='vm' THEN 'endpoint'
    WHEN json_type(t.accepted_contract_json,'$.projectEndpointNodeIds')='array' THEN
      CASE WHEN ${route} AND EXISTS(
           SELECT 1 FROM json_each(t.accepted_contract_json,'$.projectRouteFallbackNodeIds') r
           WHERE r.value=${node}) THEN 'route'
           WHEN EXISTS(SELECT 1 FROM json_each(t.accepted_contract_json,'$.projectEndpointNodeIds') e
                       WHERE e.value=${node}) THEN 'endpoint' ELSE 'route' END END`;
}

const selectedTransport = `COALESCE(n.transport,(
  SELECT ${placementTransport("a.node_id")} AS planned
  FROM managed_network_members prior JOIN tickets t ON t.id=prior.ticket_id
  JOIN allocations a ON a.ticket_id=t.id AND a.purpose='tenant' AND a.desired_state='present'
  WHERE prior.network_id=n.id AND prior.state<>'detached' AND planned IS NOT NULL LIMIT 1
))`;

/** Scheduling and the final reservation must see the same project transport. */
export async function projectTransport(storage: Storage, networkId: string) {
  const row = await storage.get<{ transport: "route" | "endpoint" | null }>(
    `SELECT ${selectedTransport} AS transport FROM managed_networks n WHERE n.id=?`,
    [networkId],
  );
  return row?.transport ?? undefined;
}

/** Run under the allocation write lock. No identity is pinned by a failed reservation. */
export function projectTransportGuard(
  ticketId: string,
  nodeId: string,
  observed?: "route" | "endpoint",
): Statement[] {
  // A dual-capability join can follow an existing route. Pin that choice in
  // the same transaction so the first member leaving cannot flip the recipe.
  return [
    {
      kind: "run",
      sql: `WITH choice AS MATERIALIZED (
        SELECT n.id, candidate.observed, ${selectedTransport} AS selected,
               ${placementTransport("candidate.id", "candidate.observed='route'")} AS planned
        FROM managed_network_members m JOIN tickets t ON t.id=m.ticket_id
          JOIN managed_networks n ON n.id=m.network_id
          CROSS JOIN (SELECT ? AS id, ? AS observed) candidate
        WHERE m.ticket_id=? AND m.state='reserved' AND n.state='open' AND n.admission<>'stopped'
      )
      UPDATE managed_networks AS n SET transport=CASE
        WHEN c.observed='route' AND c.planned='route' THEN 'route' ELSE n.transport END
      FROM choice c WHERE c.id=n.id AND (c.observed IS NULL OR c.observed=c.selected)
        AND COALESCE(c.planned=c.selected,1)`,
      params: [nodeId, observed ?? null, ticketId],
      expectChanges: 1,
    },
  ];
}

/** Prepare the network-owned compare-and-set inside the caller's replacement transaction. */
export async function projectPeerReplacement(
  db: Storage,
  ticketId: string,
  allocationId: string,
  generation: number,
  nodeId: string,
  workloadId: string,
  priorPeerId: string,
  replacement?: string,
) {
  const row = await db.get<{ network: string; endpoint: string | null }>(
    "SELECT network_id AS network,endpoint_json AS endpoint FROM managed_network_members WHERE ticket_id=?",
    [ticketId],
  );
  if (!row?.endpoint) return undefined;
  const statement: Statement = {
    kind: "run",
    expectChanges: 1,
    sql: `UPDATE managed_network_members AS m SET endpoint_json=CASE WHEN ? IS NULL THEN endpoint_json
      ELSE json_set(endpoint_json,'$.peerContainerId',?) END
      WHERE ticket_id=? AND network_id=? AND state='attached' AND endpoint_json=?
        AND EXISTS(SELECT 1 FROM managed_networks n WHERE n.id=m.network_id AND n.state='open' AND n.transport='endpoint' AND n.admission='project')
        AND address=json_extract(endpoint_json,'$.address')
        AND json_extract(endpoint_json,'$.allocationId')=? AND json_extract(endpoint_json,'$.generation')=?
        AND json_extract(endpoint_json,'$.nodeId')=? AND json_type(endpoint_json,'$.isolated')='object'
        AND json_extract(endpoint_json,'$.workloadId')=? AND json_extract(endpoint_json,'$.peerContainerId')=?
        AND json_extract(endpoint_json,'$.keyRemoved')=1 AND json_extract(endpoint_json,'$.publicKey')<>''
        AND json_extract(endpoint_json,'$.peerId')<>'' AND json_extract(endpoint_json,'$.fqdn')<>''`,
    params: [
      replacement ?? null,
      replacement ?? null,
      ticketId,
      row.network,
      row.endpoint,
      allocationId,
      generation,
      nodeId,
      workloadId,
      priorPeerId,
    ],
  };
  return {
    network: row.network,
    fingerprint: createHash("sha256").update(row.endpoint).digest("hex"),
    statement,
  };
}

/** Atomically reserves the network along with its original Ticket. */
export function reserveManagedNetwork(
  ticketId: string,
  plan: NetworkAdmission,
  now: number,
): Statement[] {
  return [
    ...(plan.create
      ? [
          {
            kind: "run" as const,
            sql: "INSERT INTO managed_networks(id,owner_consumer_id,name,lifetime,gateway_id,group_id,created_at_ms,admission) VALUES(?,?,?,?,?,?,?,?)",
            params: [
              plan.networkId,
              plan.ownerId,
              plan.create.name,
              plan.create.lifetime,
              plan.access.gatewayId,
              plan.access.groupId,
              now,
              plan.create.lifetime === "while_in_use" ? "project" : "owner",
            ],
            expectChanges: 1,
          },
        ]
      : []),
    {
      kind: "run",
      sql: `INSERT INTO managed_network_members(ticket_id,network_id)
        SELECT t.id,n.id FROM managed_networks n
        JOIN tickets t ON t.id=? AND t.consumer_id=? AND t.phase='queued'
        WHERE n.id=? AND n.state='open' AND n.gateway_id=? AND n.group_id=?
          AND (n.admission='project' OR (n.admission='owner' AND n.owner_consumer_id=t.consumer_id))`,
      params: [
        ticketId,
        plan.ownerId,
        plan.networkId,
        plan.access.gatewayId,
        plan.access.groupId,
      ],
      expectChanges: 1,
    },
  ];
}

export class SQLiteManagedNetworks implements ManagedNetworkStore {
  constructor(private readonly storage: Storage) {}

  async list(
    ownerId: string,
    access?: NetworkAccess,
  ): ReturnType<ManagedNetworkStore["list"]> {
    const rows = await this.storage.all<Row>(
      `SELECT id,name,lifetime,state,admission,${selectedTransport} AS transport FROM managed_networks n
       WHERE n.state='open' AND (? IS NULL OR (n.gateway_id=? AND n.group_id=?)) AND (
         (n.admission='owner' AND n.owner_consumer_id=?) OR
         (n.admission='project' AND EXISTS (
           SELECT 1 FROM managed_network_members m JOIN tickets t ON t.id=m.ticket_id
           WHERE m.network_id=n.id AND t.consumer_id=? AND m.state<>'detached'
             AND t.phase IN ('queued','reserved','provisioning','ready')
         ))
       ) ORDER BY created_at_ms,id`,
      [
        access?.gatewayId ?? null,
        access?.gatewayId ?? null,
        access?.groupId ?? null,
        ownerId,
        ownerId,
      ],
    );
    return rows.map(listing);
  }

  async get(id: string, ownerId?: string): Promise<ManagedNetwork | undefined> {
    // An authorized join needs the first committed allocation even before
    // provider startup. Reconciliation still reads only the native binding.
    const row = await this.storage.get<Row>(
      ownerId === undefined
        ? "SELECT * FROM managed_networks WHERE id=?"
        : `SELECT n.*, ${selectedTransport} AS selected_transport FROM managed_networks n
           WHERE n.id=? AND ((n.admission='owner' AND n.owner_consumer_id=?) OR (n.admission='project' AND n.state='open'))`,
      ownerId === undefined ? [id] : [id, ownerId],
    );
    return row
      ? network({
          ...row,
          transport: row.selected_transport ?? row.transport ?? null,
        })
      : undefined;
  }

  async member(ticketId: string): Promise<NetworkMember | undefined> {
    const row = await this.storage.get<Row>(members + " WHERE m.ticket_id=?", [
      ticketId,
    ]);
    if (!row) return undefined;
    const state = row.member_state;
    if (
      state !== "reserved" &&
      state !== "attaching" &&
      state !== "attached" &&
      state !== "detached"
    )
      throw new Error("managed_network_member_state");
    return {
      network: network(row),
      ...((row.planned_transport === "route" ||
        row.planned_transport === "endpoint") && {
        plannedTransport: row.planned_transport,
      }),
      consumerId: String(row.consumer_id),
      ...(row.declared_services
        ? { services: JSON.parse(row.declared_services) }
        : {}),
      ticketId,
      ...(row.ticket_phase === "released" ? { released: true as const } : {}),
      ...(row.exit_name != null || row.exit_fingerprint != null
        ? {
            exit: {
              name: row.exit_name ?? "",
              fingerprint: row.exit_fingerprint ?? "",
            },
          }
        : {}),
      address: row.address ?? null,
      routeId: row.route_id ?? null,
      ...(row.endpoint_json
        ? { endpoint: JSON.parse(row.endpoint_json) as EndpointBinding }
        : {}),
      state,
    };
  }

  async pinRoute(ticketId: string): Promise<void> {
    const result = await this.storage.run(
      `UPDATE managed_networks SET transport='route' WHERE state='open'
      AND (transport IS NULL OR transport='route')
      AND id=(SELECT network_id FROM managed_network_members m JOIN tickets t ON t.id=m.ticket_id
      WHERE m.ticket_id=? AND m.state<>'detached' AND t.phase IN ('queued','reserved','provisioning','ready'))`,
      [ticketId],
    );
    if (result.changes !== 1n)
      throw new Error("managed_network_transport_changed");
  }

  async releasedEndpoints(): Promise<string[]> {
    const rows = await this.storage.all<{
      ticket_id: string;
    }>(`SELECT m.ticket_id FROM managed_network_members m
      JOIN tickets t ON t.id=m.ticket_id WHERE t.phase='released' AND m.endpoint_json IS NOT NULL
      AND m.state<>'detached' ORDER BY t.released_at_ms,m.ticket_id`);
    return rows.map((row) => row.ticket_id);
  }

  async rejectEffect(
    networkId: string,
    effect: string,
    status: number,
  ): Promise<void> {
    const path = "$." + effect;
    const result = await this.storage.run(
      `UPDATE managed_networks SET native_attempts_json=json_set(native_attempts_json,?,json_object('rejected',?))
      WHERE id=? AND transport IN ('endpoint','route') AND state<>'closed' AND json_extract(native_attempts_json,?)=1`,
      [path, status, networkId, path],
    );
    if (result.changes !== 1n) throw new Error("network_claim_changed");
  }

  async endpointBindings(
    networkId: string,
  ): Promise<readonly EndpointBinding[]> {
    const rows = await this.storage.all<{ endpoint_json: string }>(
      `SELECT endpoint_json FROM managed_network_members
        WHERE network_id=? AND state IN ('attaching','attached') AND json_extract(endpoint_json,'$.keyId') IS NOT NULL`,
      [networkId],
    );
    return rows.map((row) => JSON.parse(row.endpoint_json) as EndpointBinding);
  }

  async beginEndpoint(
    ticketId: string,
    nodeId: string,
    managementOrigin: string,
    config: Parameters<ManagedNetworkStore["beginEndpoint"]>[3],
  ): Promise<void> {
    const { isolated, ...identity } = config;
    const { portEnd, ...transport } = isolated ?? {};
    const remotePort = isolated?.remotePort ?? isolated?.port;
    // Resolve the remote policy against the configured lower bound before
    // assigning a local host port. A retry must never change either value.
    const binding = {
      ...identity,
      nodeId,
      ...(isolated && {
        isolated: {
          ...transport,
          remotePort,
          remotePortEnd: isolated.remotePortEnd ?? portEnd ?? remotePort,
        },
      }),
    };
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE managed_networks SET transport='endpoint', endpoint_origin=?
         WHERE id=(SELECT network_id FROM managed_network_members WHERE ticket_id=?)
         AND admission='project' AND state='open' AND (transport IS NULL OR (transport='endpoint' AND endpoint_origin=?))`,
        params: [managementOrigin, ticketId, managementOrigin],
        expectChanges: 1,
      },
      {
        kind: "run",
        // The first gap is either the lower bound or the successor of a
        // held port. Include unfinished cleanup across all projects on this node.
        sql: `WITH held(port) AS MATERIALIZED (
           SELECT json_extract(endpoint_json,'$.isolated.port') FROM managed_network_members
           WHERE state<>'detached' AND json_extract(endpoint_json,'$.nodeId')=?
           AND json_extract(endpoint_json,'$.isolated.bindIpv4')=?
         ), candidates(port) AS (
           SELECT CAST(? AS INTEGER) UNION ALL SELECT port+1 FROM held
         ), chosen(port) AS (
           SELECT MIN(port) FROM candidates WHERE port BETWEEN ? AND ?
           AND port NOT IN (SELECT port FROM held)
         )
         UPDATE managed_network_members AS m SET
         state=CASE WHEN m.state='reserved' THEN 'attaching' ELSE m.state END,
         endpoint_json=COALESCE(m.endpoint_json,json_patch(
           json_replace(?,'$.isolated.port',chosen.port),
           json_object('allocationId',a.id,'generation',a.generation)))
         FROM tickets t JOIN allocations a ON a.ticket_id=t.id CROSS JOIN chosen
         WHERE t.id=? AND t.id=m.ticket_id AND a.node_id=? AND a.desired_state='present'
         AND (t.phase='ready' OR (t.phase='provisioning' AND (t.provision_deadline_ms IS NULL OR t.provision_deadline_ms>${sqliteCurrentTimeMs}))) AND m.state<>'detached'
         AND (m.endpoint_json IS NOT NULL OR ? IS NULL OR chosen.port IS NOT NULL)
         AND (m.endpoint_json IS NULL OR (json_extract(m.endpoint_json,'$.allocationId')=a.id
           AND json_extract(m.endpoint_json,'$.generation')=a.generation))`,
        params: [
          nodeId,
          isolated?.bindIpv4 ?? null,
          isolated?.port ?? null,
          isolated?.port ?? null,
          portEnd ?? isolated?.port ?? null,
          JSON.stringify(binding),
          ticketId,
          nodeId,
          isolated?.port ?? null,
        ],
        expectChanges: 1,
      },
    ]);
  }

  /** Rebuild a private listener only on the machine and engine of the original operation. */
  async deviceServiceTargets(ticketId?: string) {
    const rows = await this.storage.all<{
      ticketId: string;
      consumerId: string;
      installationId: string;
      runtimeId: string;
      engineId: string;
      enrollmentId: string;
      origin: string;
      gatewayId: string;
      groupId: string;
      binding: string;
    }>(
      `SELECT m.ticket_id ticketId,t.consumer_id consumerId,installed.installation_id installationId,
          a.runtime_identity_id runtimeId,i.native_id engineId,e.id enrollmentId,
          n.endpoint_origin origin,n.gateway_id gatewayId,n.group_id groupId,m.endpoint_json binding
        FROM managed_network_members m JOIN managed_networks n ON n.id=m.network_id
        JOIN tickets t ON t.id=m.ticket_id JOIN allocations a ON a.ticket_id=t.id
        JOIN installations installed ON installed.singleton=1
        JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation AND o.kind='allocation.provision'
        JOIN provider_connection_revisions r ON r.id=o.connection_revision_id AND r.verified_runtime_identity_id=a.runtime_identity_id
        JOIN runtime_identities i ON i.id=a.runtime_identity_id AND i.native_kind='docker_engine'
        JOIN host_enrollments e ON e.id=r.provider_endpoint_id AND e.machine_id=a.machine_id
        WHERE r.endpoint_ref='device://'||e.id AND json_extract(r.config_json,'$.transport')='device'
          AND e.device_credential_hash IS NOT NULL AND e.host_identity IS NOT NULL
          AND json_extract(m.endpoint_json,'$.deviceRelay')=1
          AND json_extract(m.endpoint_json,'$.nodeId')=a.node_id
          AND json_extract(m.endpoint_json,'$.allocationId')=a.id
          AND json_extract(m.endpoint_json,'$.generation')=a.generation
          AND ${activeEndpoint(activeLeaseUseSql)} AND (? IS NULL OR m.ticket_id=?)`,
      [ticketId ?? null, ticketId ?? null],
    );
    return rows.map(({ binding, ...target }) => ({
      ...target,
      endpoint: JSON.parse(binding) as EndpointBinding,
    }));
  }

  async assertEndpointActive(member: NetworkMember): Promise<void> {
    // Observation can be unknown after a transient Agent outage. Only the
    // freshly re-inspected, same-generation VM may recover its own service.
    // The original first-claim deadline applies until the lease is claimed.
    const authority =
      member.endpoint?.guest === "linux" || member.endpoint?.guest === "macos"
        ? `${currentLeaseAuthoritySql} AND a.observed_state IN ('running','unknown') AND (l.claimed_at_ms IS NOT NULL OR l.claim_by_ms > (${sqliteCurrentTimeMs}))`
        : activeLeaseUseSql;
    if (
      !member.endpoint ||
      !(await this.storage.get(
        `SELECT 1 FROM managed_network_members m JOIN managed_networks n ON n.id=m.network_id
      JOIN tickets t ON t.id=m.ticket_id JOIN allocations a ON a.ticket_id=t.id
      WHERE m.ticket_id=? AND m.endpoint_json=? AND ${activeEndpoint(authority)} AND a.id=? AND a.generation=?`,
        [
          member.ticketId,
          JSON.stringify(member.endpoint),
          member.endpoint.allocationId,
          member.endpoint.generation,
        ],
      ))
    )
      throw new Error("endpoint_no_longer_active");
  }

  async saveEndpoint(
    member: NetworkMember,
    data: EndpointBinding,
    active: boolean,
  ): Promise<void> {
    if (!member.endpoint) throw new Error("endpoint_not_reserved");
    const result = await this.storage.run(
      `UPDATE managed_network_members
       SET endpoint_json=?,address=?,state=CASE WHEN ? THEN 'attached' ELSE state END
       WHERE ticket_id=? AND endpoint_json=? AND state IN ('attaching','attached')
       AND (?=0 OR EXISTS(SELECT 1 FROM tickets t JOIN allocations a ON a.ticket_id=t.id
         JOIN managed_networks n ON n.id=managed_network_members.network_id
         WHERE t.id=? AND (t.phase='ready' OR (t.phase='provisioning' AND (t.provision_deadline_ms IS NULL OR t.provision_deadline_ms>${sqliteCurrentTimeMs}))) AND a.desired_state='present'
         AND a.id=? AND a.generation=? AND n.state='open' AND n.admission='project'))`,
      [
        JSON.stringify(data),
        data.address ?? null,
        Number(Boolean(data.peerId && data.keyRemoved)),
        member.ticketId,
        JSON.stringify(member.endpoint),
        Number(active),
        member.ticketId,
        member.endpoint.allocationId,
        member.endpoint.generation,
      ],
    );
    if (result.changes !== 1n) throw new Error("endpoint_authority_changed");
  }

  async saveZone(network: ManagedNetwork, zone: ProjectZone) {
    // A configuration reload cannot redirect an existing project's DNS.
    if (
      network.zone &&
      (network.zone.domain !== zone.domain ||
        network.zone.negativeResolver?.ip !== zone.negativeResolver?.ip ||
        network.zone.negativeResolver?.port !== zone.negativeResolver?.port ||
        (network.zone.nameserverId &&
          network.zone.nameserverId !== zone.nameserverId))
    )
      throw Error("project_directory_changed");
    // Returning the last ticket stops admission before external cleanup. Only
    // an empty device set on the same bound objects can pass that boundary.
    const withdrawing =
      network.zone?.groupId &&
      network.zone.groupId === zone.groupId &&
      network.zone.policyId === zone.policyId &&
      network.zone.zoneId === zone.zoneId &&
      network.zone.nameserverId === zone.nameserverId &&
      (zone.pending ?? zone.assigned).length === 0;
    const changed = await this.storage.run(
      `UPDATE managed_networks SET native_attempts_json=json_set(native_attempts_json,'$.directory',json(?))
       WHERE id=? AND transport='endpoint' AND (admission='project' OR (admission='stopped' AND ?=1)) AND state<>'closed'
       AND endpoint_origin=? AND project_group_id=?
       AND json_extract(native_attempts_json,'$.directory') IS json(?)`,
      [
        JSON.stringify(zone),
        network.id,
        withdrawing ? 1 : 0,
        network.endpointOrigin ?? null,
        network.projectGroupId ?? null,
        network.zone ? JSON.stringify(network.zone) : null,
      ],
    );
    if (changed.changes !== 1n) throw Error("project_directory_changed");
  }

  async recordDirectoryWithdrawal(
    network: ManagedNetwork,
    field: DirectoryResourceId,
    id: string,
  ) {
    const effect = {
      zoneId: "directory_zone",
      nameserverId: "directory_nameserver",
      policyId: "directory_policy",
      groupId: "directory_devices",
    }[field];
    if (
      !network.zone ||
      network.zone[field] ||
      !id ||
      !network.attempted.includes(effect)
    )
      throw Error("project_directory_changed");
    const changed = await this.storage.run(
      `UPDATE managed_networks SET native_attempts_json=json_set(native_attempts_json,'$.directory',json(?))
       WHERE id=? AND transport='endpoint' AND (state='closing' OR (state='open' AND admission='stopped'))
       AND endpoint_origin=? AND project_group_id=? AND json_extract(native_attempts_json,?)=1
       AND json_extract(native_attempts_json,'$.directory')=json(?)`,
      [
        JSON.stringify({ ...network.zone, [field]: id }),
        network.id,
        network.endpointOrigin ?? null,
        network.projectGroupId ?? null,
        "$." + effect,
        JSON.stringify(network.zone),
      ],
    );
    if (changed.changes !== 1n) throw Error("project_directory_changed");
  }

  async developerProjects() {
    const rows = await this.storage.all<{ id: string }>(
      "SELECT id FROM managed_networks WHERE state='open' AND transport='endpoint' AND json_extract(native_attempts_json,'$.directory.groupId') IS NOT NULL",
    );
    return rows.map((r) => r.id);
  }

  async developerStatus(
    enrollmentId: string,
  ): Promise<"online" | "offline" | "removed"> {
    const row = await this.storage.get<{ online: bigint | null }>(
      `SELECT
     e.device_live_seen_at_ms > (${sqliteCurrentTimeMs}) - ? AS online
     FROM host_enrollments e WHERE e.id=? AND e.device_credential_hash IS NOT NULL
     AND e.host_identity IS NOT NULL AND e.machine_id IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM host_retirements r WHERE r.enrollment_id=e.id)`,
      [deviceSyncTimeoutMs, enrollmentId],
    );
    return !row ? "removed" : row.online ? "online" : "offline";
  }

  async projectMembership(id: string) {
    const rows = await this.storage.all<{
      consumer_id: string;
      observed_state: string;
      publication: string | null;
      public_key: string | null;
    }>(
      `SELECT t.consumer_id,a.observed_state,json_extract(m.endpoint_json,'$.publicKey') AS public_key,CASE WHEN json_extract(m.endpoint_json,'$.publication.zoneId')=json_extract(n.native_attempts_json,'$.directory.zoneId')
         THEN json_extract(m.endpoint_json,'$.publication') END AS publication
      FROM managed_network_members m JOIN managed_networks n ON n.id=m.network_id
      JOIN tickets t ON m.ticket_id=t.id JOIN consumers c ON c.id=t.consumer_id
      JOIN allocations a ON a.ticket_id=t.id JOIN leases l ON l.ticket_id=t.id AND l.allocation_id=a.id AND l.generation=a.generation
      WHERE m.network_id=? AND n.state='open' AND n.admission='project' AND n.transport='endpoint' AND m.state='attached'
       AND c.status='active' AND a.id=json_extract(m.endpoint_json,'$.allocationId')
       AND a.generation=json_extract(m.endpoint_json,'$.generation')
       AND a.node_id=json_extract(m.endpoint_json,'$.nodeId') AND json_extract(m.endpoint_json,'$.keyRemoved')=1
       AND json_extract(m.endpoint_json,'$.peerId')<>'' AND ${currentLeaseAuthoritySql}
       AND l.claimed_at_ms IS NOT NULL AND a.observed_state IN ('running','unknown') ORDER BY t.created_at_ms,t.id`,
      [id],
    );
    const active = new Set<string>(),
      uncertain = new Set<string>();
    const publications: LivePublication[] = [];
    for (const row of rows) {
      if (row.observed_state === "unknown") {
        uncertain.add(row.consumer_id);
        continue;
      }
      active.add(row.consumer_id);
      if (row.publication)
        publications.push({
          consumerId: row.consumer_id,
          publicKey: row.public_key,
          publication: JSON.parse(row.publication),
        });
    }
    return { active, uncertain, publications };
  }

  async bindProject(
    id: string,
    kind: "group" | "policy",
    nativeId: string,
  ): Promise<void> {
    const column = kind === "group" ? "project_group_id" : "project_policy_id";
    const result = await this.storage.run(
      `UPDATE managed_networks SET ${column}=? WHERE id=? AND transport='endpoint' AND state<>'closed' AND (${column} IS NULL OR ${column}=?)`,
      [nativeId, id, nativeId],
    );
    if (result.changes !== 1n) throw new Error("project_identity_changed");
  }

  async beginAttach(ticketId: string, address: string): Promise<void> {
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE managed_networks SET transport='route' WHERE state='open' AND (transport IS NULL OR transport='route')
        AND id=(SELECT network_id FROM managed_network_members WHERE ticket_id=?)`,
        params: [ticketId],
        expectChanges: 1,
      },
      {
        kind: "run",
        sql: `UPDATE managed_network_members SET state=CASE WHEN state='attached' THEN state ELSE 'attaching' END,address=?
       WHERE ticket_id=? AND endpoint_json IS NULL AND (state='reserved' OR (state IN ('attaching','attached') AND address=?))
         AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=? AND t.phase='provisioning')`,
        params: [address, ticketId, address, ticketId],
        expectChanges: 1,
      },
    ]);
  }

  async bindNetwork(id: string, upstreamId: string): Promise<void> {
    const result = await this.storage.run(
      "UPDATE managed_networks SET upstream_id=? WHERE id=? AND state='open' AND (upstream_id IS NULL OR upstream_id=?)",
      [upstreamId, id, upstreamId],
    );
    if (result.changes !== 1n)
      throw new Error("managed_network_upstream_changed");
  }

  async bindRoute(ticketId: string, routeId: string): Promise<void> {
    const result = await this.storage.run(
      "UPDATE managed_network_members SET route_id=?,state='attached' WHERE ticket_id=? AND state IN ('attaching','attached') AND (route_id IS NULL OR route_id=?)",
      [routeId, ticketId, routeId],
    );
    if (result.changes !== 1n) throw new Error("managed_network_route_changed");
  }

  async recordWithdrawal(
    networkId: string,
    upstreamId: string,
    member?: Readonly<{ ticketId: string; address: string }>,
  ) {
    const result = member
      ? await this.storage.run(
          `UPDATE managed_network_members SET route_id=?
          WHERE network_id=? AND ticket_id=? AND address=? AND endpoint_json IS NULL
            AND state IN ('attaching','attached') AND (route_id IS NULL OR route_id=?)`,
          [upstreamId, networkId, member.ticketId, member.address, upstreamId],
        )
      : await this.storage.run(
          `UPDATE managed_networks SET upstream_id=?
          WHERE id=? AND state='closing' AND transport='route' AND (upstream_id IS NULL OR upstream_id=?)`,
          [upstreamId, networkId, upstreamId],
        );
    if (result.changes !== 1n) throw new Error("network_withdrawal_changed");
  }

  async detached(ticketId: string): Promise<void> {
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE managed_network_members SET state='detached',address=NULL,route_id=NULL WHERE ticket_id=? AND (endpoint_json IS NULL OR EXISTS(SELECT 1 FROM tickets WHERE id=managed_network_members.ticket_id AND phase='released'))",
        params: [ticketId],
      },
      {
        kind: "run",
        sql: `UPDATE managed_networks SET state='closing' WHERE lifetime='while_in_use' AND state='open'
        AND id=(SELECT network_id FROM managed_network_members WHERE ticket_id=?)
        AND NOT EXISTS(SELECT 1 FROM managed_network_members WHERE network_id=managed_networks.id AND state<>'detached')`,
        params: [ticketId],
      },
    ]);
  }

  async beginClose(id: string, ownerId: string): Promise<boolean> {
    const result = await this.storage.run(
      `UPDATE managed_networks SET state='closing' WHERE id=? AND admission='owner' AND owner_consumer_id=? AND state IN ('open','closing')
       AND NOT EXISTS(SELECT 1 FROM managed_network_members m WHERE m.network_id=managed_networks.id AND m.state<>'detached')`,
      [id, ownerId],
    );
    return result.changes === 1n;
  }

  async closing(): Promise<ManagedNetwork[]> {
    const rows = await this.storage.all<Row>(
      "SELECT * FROM managed_networks WHERE state='closing' ORDER BY created_at_ms,id",
    );
    return rows.map(network);
  }

  async closed(id: string): Promise<void> {
    await this.storage.run(
      "UPDATE managed_networks SET state='closed' WHERE id=? AND state='closing'",
      [id],
    );
  }

  async claimEffect(id: string, key: string): Promise<boolean> {
    const path = "$." + key;
    const result = await this.storage.run(
      "UPDATE managed_networks SET native_attempts_json=json_set(native_attempts_json,?,1) WHERE id=? AND state='open' AND (json_type(native_attempts_json,?) IS NULL OR json_type(native_attempts_json,?)='object')",
      [path, id, path, path],
    );
    return result.changes === 1n;
  }
}
