import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type {
  EndpointBinding,
  NetworkMember,
  ProjectExit,
} from "@hitchlet/resources/managed-network";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import {
  NetBirdNetworkGateway,
  openNetBirdGateway,
} from "../src/bootstrap/network/netbird.js";

const exit: ProjectExit = {
  name: "north",
  routeId: "default",
  peerId: "router",
  groupId: "clients",
  ip: "100.91.2.4",
};
const node = {
  origin: "http://192.0.2.1:18080",
  image: "netbirdio/netbird@sha256:" + "0".repeat(64),
  launcherFile: "unused",
  launcherSha256: "0".repeat(64),
};
const allow = (from: string, to: string) => ({
  enabled: true,
  action: "accept",
  protocol: "all",
  bidirectional: true,
  sources: [{ id: from }],
  destinations: [{ id: to }],
});

function fixture() {
  const route = {
    id: exit.routeId,
    peer: exit.peerId,
    groups: [exit.groupId],
    enabled: true,
    skip_auto_apply: false,
    network: "0.0.0.0/0",
    masquerade: true,
  };
  const resolver = {
    id: "resolver",
    primary: true,
    enabled: true,
    groups: [exit.groupId],
    nameservers: [{ ip: exit.ip, port: 53, ns_type: "udp" }],
  };
  const router = {
    id: exit.peerId,
    connected: true,
    ip: exit.ip,
    groups: [{ id: "all" }, { id: "devices" }],
  };
  const devices = {
    id: "devices",
    resources_count: 0,
    peers: [{ id: exit.peerId }],
  };
  const rules = [allow(exit.groupId, devices.id)];
  const rows: Record<string, Record<string, unknown>[]> = {
    groups: [
      { id: "all", name: "All" },
      { id: exit.groupId, resources_count: 0 },
      devices,
      { id: "project", name: "hitchlet-test" },
    ],
    policies: [
      { id: "exit", enabled: true, rules },
      {
        id: "policy",
        name: "hitchlet-test",
        enabled: true,
        rules: [allow("project", "project")],
      },
    ],
    peers: [router],
    routes: [route],
    "dns/nameservers": [resolver],
    "setup-keys": [],
  };
  const writes: string[] = [];
  const gateway = new NetBirdNetworkGateway(
    {
      managementOrigin: "https://control.invalid",
      gatewayId: "gateway",
      routingPeerId: "unused",
      tokenFile: "unused",
      consumers: {},
      nodes: {},
      projectExits: {
        north: {
          routeId: exit.routeId,
          peerId: exit.peerId,
          groupId: exit.groupId,
          ip: exit.ip,
        },
      },
      dockerEndpoints: {
        east: { ...node, isolated: { remoteIpv4: "192.0.2.2", port: 51234 } },
        west: node,
      },
    },
    async () => "fixture",
    async () => true,
    async (url, opts) => {
      const path = new URL(String(url)).pathname.slice("/api/".length);
      if (opts?.method === "GET" && rows[path])
        return Response.json(rows[path]);
      writes.push(opts?.method + " " + path);
      if (opts?.method === "POST" && path === "setup-keys") {
        const key = {
          ...JSON.parse(String(opts.body)),
          id: "once",
          revoked: false,
          used_times: 0,
        };
        rows[path]!.push(key);
        return Response.json({ id: key.id, key: "fixture-only" });
      }
      if (opts?.method === "DELETE") {
        const [kind, id] = path.split("/");
        rows[kind!] = rows[kind!]!.filter((item) => item.id !== id);
        return new Response(null, { status: 204 });
      }
      throw Error("Unexpected request " + path);
    },
  );
  const endpoints = gateway.endpoints;
  return {
    endpoints,
    rows,
    writes,
    rules,
    route,
    resolver,
    devices,
    router,
    verify: () => endpoints.verifyExit(exit, "project"),
  };
}

it("checks the selected route and resolver only against groups effective for this ticket", async () => {
  const f = fixture();
  expect(f.endpoints.exits()).toEqual([exit]);
  expect(f.endpoints.isolatedNodes()).toEqual(["east"]);
  f.rows.routes!.push({ ...f.route, id: "other", groups: ["unrelated"] });
  f.rows["dns/nameservers"]!.push({
    ...f.resolver,
    id: "stale",
    enabled: false,
  });
  await f.verify();
  expect(f.writes).toEqual([]);
});

it.each([
  [
    "extra project route",
    (f) =>
      f.rows.routes!.push({ ...f.route, id: "other", groups: ["project"] }),
  ],
  [
    "All group split route",
    (f) =>
      f.rows.routes!.push({
        ...f.route,
        id: "other",
        groups: ["all"],
        network: "0.0.0.0/1",
      }),
  ],
  ["manual route", (f) => (f.route.skip_auto_apply = true)],
  ["rebound router", (f) => (f.route.peer = "different")],
  ["second router", (f) => f.devices.peers.push({ id: "other" })],
  ["lateral access", (f) => f.rules.push(allow("clients", "clients"))],
  ["wrong gateway address", (f) => (f.router.ip = "100.91.2.9")],
  ["unavailable gateway", (f) => (f.router.connected = false)],
  [
    "second primary DNS",
    (f) =>
      f.rows["dns/nameservers"]!.push({
        ...f.resolver,
        id: "other",
        groups: ["all"],
      }),
  ],
  ["different resolver", (f) => (f.resolver.nameservers[0]!.ip = "192.0.2.1")],
  [
    "DNS fallback",
    (f) =>
      f.resolver.nameservers.push({
        ip: "192.0.2.1",
        port: 53,
        ns_type: "udp",
      }),
  ],
] satisfies [string, (f: ReturnType<typeof fixture>) => unknown][])(
  "refuses %s before issuing credentials",
  async (_, change) => {
    const f = fixture();
    change(f);
    await expect(f.verify()).rejects.toThrow("netbird_endpoint_exit_");
    expect(f.writes).toEqual([]);
  },
);

it("only grants both frozen groups, rechecks membership and cleans up without the exit online", async ({
  onTestFinished,
}) => {
  const f = fixture();
  const root = await mkdtemp(join(tmpdir(), "hitchlet-exit-"));
  const db = await openStorage(root);
  onTestFinished(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const store = new SQLiteManagedNetworks(db);
  const endpoint: EndpointBinding = {
    ...node,
    exit,
    hostname: "renter",
    nodeId: "east",
    generation: 1,
    allocationId: "allocation",
    workloadId: "workload",
    isolated: { remoteIpv4: "192.0.2.2", port: 51234 },
  };
  const member: NetworkMember = {
    ticketId: "ticket",
    consumerId: "owner",
    network: {
      id: "test",
      name: "test",
      lifetime: "while_in_use",
      state: "open",
      ownerId: "owner",
      upstreamId: null,
      access: { groupId: "access", gatewayId: "gateway" },
      attempted: ["key_ticket"],
      endpointOrigin: f.endpoints.managementOrigin,
      transport: "endpoint",
      projectGroupId: "project",
      projectPolicyId: "policy",
    },
    state: "attaching",
    address: null,
    routeId: null,
    endpoint,
  };
  vi.spyOn(store, "assertEndpointActive").mockResolvedValue();
  vi.spyOn(store, "bindProject").mockResolvedValue();
  // Another ticket in this project uses a different, currently offline exit.
  const other = {
    ...endpoint,
    hostname: "other",
    peerId: "other-id",
    exit: {
      name: "south",
      routeId: "other-route",
      peerId: "other-router",
      ip: "100.91.2.11",
      groupId: "other-clients",
    },
  };
  const existing = {
    id: other.peerId,
    name: other.hostname,
    groups: ["all", "project", other.exit.groupId],
  };
  f.rows.peers!.push(existing);
  vi.spyOn(store, "endpointBindings").mockResolvedValue([endpoint, other]);
  const save = vi.spyOn(store, "saveEndpoint").mockResolvedValue();
  expect(await f.endpoints.provision(member, store)).toBe("fixture-only");
  const key = f.rows["setup-keys"]![0]!;
  expect(key.auto_groups).toEqual(["project", exit.groupId]);
  const proof = {
    peerContainerId: "sidecar",
    address: "100.91.2.6",
    fqdn: "renter.example",
    publicKey: "fixture-public",
  };
  const peer = {
    id: "renter-id",
    name: endpoint.hostname,
    groups: ["all", "project"],
    connected: true,
    ip: proof.address,
    dns_label: proof.fqdn,
  };
  f.rows.peers!.push(peer);
  key.used_times = 1;
  const pending = { ...member, endpoint: save.mock.calls[0]![1] };
  await expect(f.endpoints.verify(pending, proof, store)).rejects.toThrow(
    "unexpected_membership",
  );
  peer.groups.push(exit.groupId);
  peer.groups.push(other.exit.groupId);
  await expect(f.endpoints.verify(pending, proof, store)).rejects.toThrow(
    "unexpected_membership",
  );
  peer.groups.pop();
  key.auto_groups = ["project", "other"];
  await expect(f.endpoints.verify(pending, proof, store)).rejects.toThrow(
    "key_scope_changed",
  );
  key.auto_groups = [exit.groupId, "project"];
  await f.endpoints.verify(pending, proof, store);
  f.router.connected = false;
  delete f.rows.routes;
  delete f.rows["dns/nameservers"];
  await f.endpoints.detach(
    { ...member, endpoint: save.mock.calls[1]![1] },
    store,
  );
  expect(f.rows.peers).toEqual([f.router, existing]);
  expect(f.writes).toEqual([
    "POST setup-keys",
    "DELETE setup-keys/once",
    "DELETE peers/renter-id",
  ]);
});

const site = {
  peerId: "site",
  routeId: "git",
  ip: "100.91.2.7",
  groupId: "site-clients",
  domain: "corp.test",
  destination: { cidr: "10.10.5.8/32", protocol: "tcp", ports: [443] },
} as const;

it("accepts only a dedicated private route and DNS suffix in the controller configuration", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-site-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "config.json");
  const { name, ...primary } = exit;
  const load = async (
    privateNetwork: unknown,
    domain = "projects.internal",
  ) => {
    await writeFile(
      file,
      JSON.stringify({
        managementOrigin: "https://control.invalid",
        gatewayId: "21dc89f4-4d7b-40a0-8ef1-7ed504e934b2",
        routingPeerId: "unused",
        tokenFile: "unused",
        consumers: {},
        nodes: {},
        projectDirectory: { domain },
        projectExits: { [name]: { ...primary, privateNetwork } },
      }),
    );
    return openNetBirdGateway(file, async () => true);
  };
  expect((await load(site)).endpoints.exits()).toEqual([
    { ...exit, privateNetwork: site },
  ]);
  for (const domain of ["corp.test", "A.corp.test", "netbird.selfhosted"])
    await expect(load(site, domain)).rejects.toThrow();
  await expect(
    load({ ...site, domain: "dns.corp.test" }, "corp.test"),
  ).rejects.toThrow();
  await expect(load(site, "mycorp.test")).resolves.toBeDefined();
  for (const bad of [
    ...Object.entries(primary).map(([key, value]) => ({
      ...site,
      [key]: value,
    })),
    ...[
      "*",
      "internal",
      "corp.test.",
      "projects.internal",
      "n-foo.projects.internal",
      "netbird.selfhosted",
      "192.168.1.1",
    ].map((domain) => ({ ...site, domain })),
    ...[
      "10.0.0.0/8",
      "0.0.0.0/0",
      "100.64.0.1/32",
      "172.32.1.1/32",
      "169.254.1.1/32",
    ].map((cidr) => ({ ...site, destination: { ...site.destination, cidr } })),
    { ...site, destination: { ...site.destination, destinationScope: "host" } },
    { ...site, destination: { ...site.destination, ports: [] } },
  ])
    await expect(load(bad)).rejects.toThrow();
});

it("checks private and default distribution separately before handing out any credentials", async () => {
  const f = fixture(),
    client = site.groupId;
  const assigned = { ...exit, privateNetwork: site };
  const verify = () => f.endpoints.verifyExit(assigned, "project");
  const route = {
    ...f.route,
    id: site.routeId,
    network: site.destination.cidr,
    peer: site.peerId,
    groups: [client],
  };
  const resolver = {
    ...f.resolver,
    id: "site-dns",
    primary: false,
    domains: [site.domain],
    groups: [client],
    nameservers: [{ ip: site.ip, port: 53, ns_type: "udp" }],
  };
  f.rows.groups!.push(
    { id: client, resources_count: 0 },
    { id: "site-device", peers: [site.peerId], resources_count: 0 },
  );
  f.rows.peers!.push({
    id: site.peerId,
    ip: site.ip,
    connected: true,
    groups: ["all", "site-device"],
  });
  f.rules.push(allow(client, "site-device"));
  f.rows.routes!.push(route);
  f.rows["dns/nameservers"]!.push(resolver);
  await verify();
  await f.verify(); // sibling profile sees only the default exit
  route.network = "10.10.5.0/24";
  await expect(verify()).rejects.toThrow("exit_route_changed");
  route.network = site.destination.cidr;
  for (const change of [
    { domains: ["test"] },
    { primary: true },
    { search_domains_enabled: true },
    { groups: [exit.groupId] },
    { nameservers: [{ ip: exit.ip, port: 53, ns_type: "udp" }] },
  ]) {
    f.rows["dns/nameservers"]![1] = { ...resolver, ...change };
    await expect(verify()).rejects.toThrow("exit_dns_changed");
  }
  f.rows["dns/nameservers"]![1] = resolver;
  f.rules.push(allow(client, exit.groupId));
  await expect(verify()).rejects.toThrow("exit_policy_changed");
  expect(f.writes).toEqual([]);
});
