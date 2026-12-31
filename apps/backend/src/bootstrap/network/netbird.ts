import { NetBirdRefusal } from "./netbird-objects.js";
import { NetBirdEndpoints, endpointConfig } from "./netbird-endpoints.js";
import { BlockList, isIPv4 } from "node:net";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { directoryConfig } from "./netbird-directory.js";
import {
  networkExitSchema,
  privateRouteTargetSchema,
} from "@hitchlet/contracts/internal";
import type {
  ManagedNetwork,
  ManagedNetworkGateway,
  ManagedNetworkStore,
  NetworkAccess,
} from "@hitchlet/resources/managed-network";

const identifier = z.string().regex(/^[a-zA-Z0-9_-]+$/u);
const routingPeer = z
  .object({
    routeId: identifier,
    peerId: identifier,
    groupId: identifier,
    ip: z.ipv4(),
  })
  .strict();

const exitConfig = routingPeer
  .extend({
    privateNetwork: routingPeer
      .extend(privateRouteTargetSchema.shape)
      .optional(),
  })
  .refine(
    ({ privateNetwork: site, ...exit }) =>
      !site ||
      (site.groupId !== exit.groupId &&
        site.routeId !== exit.routeId &&
        site.ip !== exit.ip &&
        site.peerId !== exit.peerId),
    "A private site requires a separate route, peer and client group",
  );
const guestOrigins = z.record(
  z.uuid(),
  z.url().refine((value) => {
    const url = new URL(value);
    return (
      value === url.origin &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && isIPv4(url.hostname)))
    );
  }),
);
const configSchema = z
  .object({
    gatewayId: z.uuid(),
    managementOrigin: z.url().refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" && value.replace(/\/$/u, "") === url.origin
      );
    }),
    tokenFile: z.string().min(1),
    routingPeerId: identifier,
    automaticProjects: z.boolean().optional(),
    projectDirectory: directoryConfig.optional(),
    projectExits: z.record(networkExitSchema, exitConfig).optional(),
    dockerEndpoints: z.record(z.uuid(), endpointConfig).optional(),
    tartLinuxEndpoints: guestOrigins.optional(),
    tartMacosEndpoints: guestOrigins.optional(),
    hypervLinuxEndpoints: guestOrigins.optional(),
    dockerRoutingInterfaces: z
      .record(z.uuid(), z.string().regex(/^wt[0-9]{1,13}$/u))
      .optional(),
    consumers: z.record(z.uuid(), identifier),
    nodes: z.record(z.uuid(), z.array(z.ipv4().or(z.cidrv4())).min(1)),
  })
  .strict()
  .refine(({ projectDirectory, projectExits }) => {
    if (!projectDirectory) return true;
    const project = projectDirectory.domain;
    const intersects = (domain: string) =>
      project === domain ||
      project.endsWith("." + domain) ||
      domain.endsWith("." + project);
    return (
      !intersects("netbird.selfhosted") &&
      !Object.values(projectExits ?? {}).some(
        (exit) => exit.privateNetwork && intersects(exit.privateNetwork.domain),
      )
    );
  }, "Project and site DNS suffixes must be disjoint");

type Config = z.output<typeof configSchema>;
type Row = Record<string, unknown> & { id: string };

const objectSchema = z.object({ id: identifier }).passthrough();
const rowsSchema = z.array(objectSchema);
const segment = encodeURIComponent;

/** NetBird Networks API, using an existing routing peer and approved resource groups. */
export class NetBirdNetworkGateway implements ManagedNetworkGateway {
  readonly endpoints: NetBirdEndpoints;
  private readonly ranges = new Map<string, BlockList>();

  constructor(
    private readonly config: Config,
    private readonly token: () => Promise<string>,
    private readonly claim: (
      networkId: string,
      effect: string,
    ) => Promise<boolean>,
    private readonly request: typeof fetch = fetch,
  ) {
    this.endpoints = new NetBirdEndpoints(
      config.gatewayId,
      config.managementOrigin,
      config.dockerEndpoints ?? {},
      claim,
      this.call.bind(this),
      Object.entries(config.projectExits ?? {}).map(([name, exit]) => ({
        ...exit,
        name,
      })),
      config.projectDirectory,
      config.tartLinuxEndpoints,
      config.hypervLinuxEndpoints,
      config.tartMacosEndpoints,
    );
    for (const [node, ranges] of Object.entries(config.nodes)) {
      const block = new BlockList();
      for (const entry of ranges) {
        const [base, amount] = entry.split("/");
        if (!base || !isIPv4(base)) throw new Error("netbird_address_invalid");
        // A gateway declaration names workload addresses, never an exit route.
        if (amount === "0") throw new Error("netbird_default_route_forbidden");
        block.addSubnet(base, Number(amount ?? 32), "ipv4");
      }
      this.ranges.set(node, block);
    }
  }

  async authorize(
    ownerId: string,
    automatic = false,
  ): Promise<NetworkAccess | undefined> {
    // Existing resource groups may already grant access to a wider audience.
    // Upgrading must not silently publish previously private profile-only workloads.
    if (automatic && !this.config.automaticProjects) return undefined;
    const groupId = this.config.consumers[ownerId];
    return groupId ? { gatewayId: this.config.gatewayId, groupId } : undefined;
  }

  dockerRoutingInterface(nodeId: string): string | undefined {
    return this.config.dockerRoutingInterfaces?.[nodeId];
  }

  nodes(access: NetworkAccess): readonly string[] {
    return access.gatewayId === this.config.gatewayId
      ? [
          ...new Set([
            ...this.ranges.keys(),
            ...Object.keys(this.endpoints.guestOrigins()),
            ...Object.keys(this.endpoints.macosGuestOrigins()),
            ...Object.keys(this.endpoints.hypervGuestOrigins()),
          ]),
        ]
      : [];
  }

  canRoute(access: NetworkAccess, nodeId: string, address?: string): boolean {
    const ranges = this.ranges.get(nodeId);
    return (
      access.gatewayId === this.config.gatewayId &&
      Boolean(
        ranges &&
          (address === undefined ||
            (isIPv4(address) &&
              !address.startsWith("127.") &&
              !address.startsWith("169.254.") &&
              !address.startsWith("0.") &&
              ranges.check(address, "ipv4"))),
      )
    );
  }

  async ensureNetwork(
    network: ManagedNetwork,
    store: ManagedNetworkStore,
  ): Promise<string> {
    this.assertGateway(network);
    const group = objectSchema.parse(
      await this.call("GET", "/groups/" + segment(network.access.groupId)),
    );
    const peer = objectSchema.parse(
      await this.call("GET", "/peers/" + segment(this.config.routingPeerId)),
    );
    if (
      group.id !== network.access.groupId ||
      group.name === "All" ||
      peer.id !== this.config.routingPeerId ||
      peer.connected !== true
    )
      throw new Error("netbird_routing_scope_unverified");
    const id = (
      await this.ensure(
        store,
        network,
        "/networks",
        "network",
        (row) => row.name === this.networkName(network),
        (row) =>
          row.description === this.marker(network) &&
          (network.upstreamId === null || row.id === network.upstreamId),
        { name: this.networkName(network), description: this.marker(network) },
      )
    ).id;
    const path = "/networks/" + segment(id) + "/routers";
    await this.ensure(
      store,
      network,
      path,
      "router",
      () => true,
      (row) =>
        row.peer === this.config.routingPeerId &&
        row.enabled === true &&
        row.masquerade === true,
      {
        peer: this.config.routingPeerId,
        enabled: true,
        masquerade: true,
        metric: 100,
      },
    );
    return id;
  }

  async ensureRoute(
    network: ManagedNetwork,
    ticketId: string,
    address: string,
    store: ManagedNetworkStore,
  ): Promise<string> {
    const parent = await this.readNativeNetwork(network);
    if (!parent) throw new Error("netbird_network_missing");
    const path = "/networks/" + segment(parent.id) + "/resources";
    return (
      await this.ensure(
        store,
        network,
        path,
        "member_" + ticketId.replaceAll("-", ""),
        (row) => row.name === this.routeName(ticketId),
        (row) => this.routeMatches(network, ticketId, address, row),
        {
          name: this.routeName(ticketId),
          description: this.marker(network) + "/" + ticketId,
          address: address + "/32",
          enabled: true,
          groups: [network.access.groupId],
        },
      )
    ).id;
  }

  async removeRoute(
    network: ManagedNetwork,
    ticketId: string,
    address: string,
    recordedId: string | undefined,
    store: ManagedNetworkStore,
  ): Promise<void> {
    const parent = await this.readNativeNetwork(network);
    if (!parent) return;
    const path = "/networks/" + segment(parent.id) + "/resources";
    const find = () =>
      this.find(
        path,
        (row) => row.name === this.routeName(ticketId) || row.id === recordedId,
      );
    const route = await find();
    if (!route) {
      if (
        !recordedId &&
        network.attempted.includes("member_" + ticketId.replaceAll("-", ""))
      )
        throw new Error("netbird_route_create_outcome_unknown");
      return;
    }
    if (
      (recordedId && route.id !== recordedId) ||
      !this.routeMatches(network, ticketId, address, route)
    )
      throw new Error("netbird_route_identity_changed");
    if (!recordedId) {
      await store.recordWithdrawal(network.id, route.id, { ticketId, address });
      recordedId = route.id;
    }
    await this.call("DELETE", path + "/" + segment(route.id));
    if (await find()) throw new Error("netbird_route_absence_unverified");
  }

  async removeNetwork(
    network: ManagedNetwork,
    store: ManagedNetworkStore,
  ): Promise<void> {
    const parent = await this.readNativeNetwork(network);
    if (!parent) {
      if (network.upstreamId === null && network.attempted.includes("network"))
        throw new Error("netbird_network_create_outcome_unknown");
      return;
    }
    const path = "/networks/" + segment(parent.id);
    const routes = rowsSchema.parse(
      await this.call("GET", path + "/resources"),
    );
    const routers = rowsSchema.parse(await this.call("GET", path + "/routers"));
    if (
      routes.length ||
      routers.length > 1 ||
      routers.some((router) => router.peer !== this.config.routingPeerId)
    )
      throw new Error("netbird_network_still_referenced");
    if (network.upstreamId === null)
      await store.recordWithdrawal(network.id, parent.id);
    await this.call("DELETE", path);
    if (await this.readNativeNetwork({ ...network, upstreamId: parent.id }))
      throw new Error("netbird_network_absence_unverified");
  }

  private assertGateway(network: ManagedNetwork) {
    // Cleanup still works when a consumer's current authorization changes.
    if (network.access.gatewayId !== this.config.gatewayId)
      throw new Error("netbird_gateway_changed");
  }

  private networkName(network: ManagedNetwork) {
    return "hitchlet-" + network.id;
  }
  private routeName(ticketId: string) {
    return "hitchlet-member-" + ticketId;
  }
  private marker(network: ManagedNetwork) {
    return "hitchlet/" + this.config.gatewayId + "/" + network.id;
  }

  private routeMatches(
    network: ManagedNetwork,
    ticketId: string,
    address: string,
    row: Row,
  ) {
    return (
      row.name === this.routeName(ticketId) &&
      row.description === this.marker(network) + "/" + ticketId &&
      (row.address === address + "/32" || row.address === address) &&
      row.enabled === true &&
      Array.isArray(row.groups) &&
      row.groups.length === 1 &&
      row.groups.some(
        (group: unknown) =>
          group === network.access.groupId ||
          (typeof group === "object" &&
            group !== null &&
            "id" in group &&
            group.id === network.access.groupId),
      )
    );
  }

  private async readNativeNetwork(
    network: ManagedNetwork,
  ): Promise<Row | undefined> {
    this.assertGateway(network);
    const row = await this.find(
      "/networks",
      (entry) =>
        entry.name === this.networkName(network) ||
        entry.id === network.upstreamId,
    );
    if (
      row &&
      (row.name !== this.networkName(network) ||
        row.description !== this.marker(network) ||
        (network.upstreamId !== null && network.upstreamId !== row.id))
    )
      throw new Error("netbird_network_identity_changed");
    return row;
  }

  private async ensure(
    store: ManagedNetworkStore,
    network: ManagedNetwork,
    path: string,
    effect: string,
    identify: (row: Row) => boolean,
    matches: (row: Row) => boolean,
    body: Record<string, unknown>,
  ): Promise<Row> {
    let row = await this.find(path, identify);
    if (!row) {
      if (!(await this.claim(network.id, effect)))
        throw new Error("netbird_create_outcome_unknown");
      try {
        await this.call("POST", path, body);
      } catch (error) {
        if (error instanceof NetBirdRefusal)
          await store.rejectEffect(network.id, effect, error.status);
        throw error;
      }
      row = await this.find(path, identify);
    }
    if (!row || !matches(row))
      throw new Error("netbird_owned_resource_unverified");
    return row;
  }

  private async find(
    path: string,
    matches: (row: Row) => boolean,
  ): Promise<Row | undefined> {
    const rows = rowsSchema.parse(await this.call("GET", path)).filter(matches);
    if (rows.length > 1) throw new Error("netbird_owned_resource_ambiguous");
    return rows[0];
  }

  private async call(
    method: "GET" | "POST" | "DELETE" | "PUT",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const secret = (await this.token()).trim();
    if (!secret) throw new Error("netbird_credential_missing");
    const response = await this.request(
      new URL("/api" + path, this.config.managementOrigin),
      {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
        headers: {
          authorization: "Token " + secret,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    if (method === "DELETE" && response.status === 404) return undefined;
    if (
      method === "POST" &&
      [400, 401, 403, 404, 405, 422].includes(response.status)
    )
      throw new NetBirdRefusal(response.status);
    if (!response.ok) throw new Error("netbird_api_" + response.status);
    if (method === "DELETE" || response.status === 204) return undefined;
    const payload: unknown = await response.json();
    // NetBird 0.83.1 encodes an empty network resource list as JSON null.
    if (
      payload === null &&
      method === "GET" &&
      response.status === 200 &&
      /^\/networks\/[^/]+\/resources$/u.test(path) &&
      /^application\/json\s*(?:;|$)/iu.test(
        response.headers.get("content-type") ?? "",
      )
    )
      return [];
    return payload;
  }
}

export async function openNetBirdGateway(
  path: string,
  claim: (networkId: string, effect: string) => Promise<boolean>,
): Promise<NetBirdNetworkGateway> {
  const config = configSchema.parse(JSON.parse(await readFile(path, "utf8")));
  return new NetBirdNetworkGateway(
    config,
    () => readFile(config.tokenFile, "utf8"),
    claim,
  );
}
