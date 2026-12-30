import {
  ManagedNetworkViewSchema,
  type ManagedNetworkView,
} from "@hitchlet/contracts";
import type {
  ManagedNetwork,
  ManagedNetworkStore,
  NetworkMember,
  NetworkAccess,
} from "@hitchlet/resources/managed-network";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import type { Storage } from "./index.js";
import type { Statement } from "./protocol.js";

type Row = Record<string, string | null>;
const members =
  "SELECT t.consumer_id,m.ticket_id,m.state AS member_state,m.address,m.route_id,n.* FROM managed_network_members m JOIN tickets t ON t.id=m.ticket_id JOIN managed_networks n ON n.id=m.network_id";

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

function network(row: Row): ManagedNetwork {
  return {
    ...view(row),
    ownerId: String(row.owner_consumer_id),
    access: {
      gatewayId: String(row.gateway_id),
      groupId: String(row.group_id),
    },
    upstreamId: row.upstream_id ?? null,
    attempted: Object.keys(JSON.parse(row.native_attempts_json ?? "{}")),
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
  ): Promise<ManagedNetworkView[]> {
    const rows = await this.storage.all<Row>(
      `SELECT id,name,lifetime,state,admission FROM managed_networks n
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
    return rows.map(view);
  }

  async get(id: string, ownerId?: string): Promise<ManagedNetwork | undefined> {
    const row = await this.storage.get<Row>(
      `SELECT * FROM managed_networks WHERE id=? ${ownerId === undefined ? "" : "AND ((admission='owner' AND owner_consumer_id=?) OR (admission='project' AND state='open'))"}`,
      ownerId === undefined ? [id] : [id, ownerId],
    );
    return row ? network(row) : undefined;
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
      consumerId: String(row.consumer_id),
      ticketId,
      address: row.address ?? null,
      routeId: row.route_id ?? null,
      state,
    };
  }

  async beginAttach(ticketId: string, address: string): Promise<void> {
    const result = await this.storage.run(
      `UPDATE managed_network_members SET state=CASE WHEN state='attached' THEN state ELSE 'attaching' END,address=?
       WHERE ticket_id=? AND (state='reserved' OR (state IN ('attaching','attached') AND address=?))
         AND EXISTS(SELECT 1 FROM tickets t WHERE t.id=? AND t.phase='provisioning')
         AND EXISTS(SELECT 1 FROM managed_networks n WHERE n.id=managed_network_members.network_id AND n.state='open')`,
      [address, ticketId, address, ticketId],
    );
    if (result.changes !== 1n)
      throw new Error("managed_network_attachment_changed");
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

  async detached(ticketId: string): Promise<void> {
    await this.storage.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE managed_network_members SET state='detached',address=NULL,route_id=NULL WHERE ticket_id=?",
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
      "UPDATE managed_networks SET native_attempts_json=json_set(native_attempts_json,?,1) WHERE id=? AND state='open' AND json_type(native_attempts_json,?) IS NULL",
      [path, id, path],
    );
    return result.changes === 1n;
  }
}
