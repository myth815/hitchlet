import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { z } from "zod";
import type {
  EndpointGateway,
  ManagedNetwork,
  ManagedNetworkStore,
  NetworkMember,
  ProjectExit,
} from "@hitchlet/resources/managed-network";

const udpPort = z.number().int().min(1024).max(65535);

export const endpointConfig = z
  .object({
    isolated: z
      .object({
        remoteIpv4: z.ipv4(),
        port: udpPort,
        portEnd: udpPort.optional(),
        remotePort: udpPort.optional(),
        remotePortEnd: udpPort.optional(),
        bindIpv4: z
          .ipv4()
          .refine((ip) => ip !== "0.0.0.0")
          .optional(),
      })
      .strict()
      .refine(
        (t) =>
          t.port <= (t.portEnd ?? t.port) &&
          (t.remotePort ?? t.port) <=
            (t.remotePortEnd ?? t.portEnd ?? t.remotePort ?? t.port),
        "Invalid isolated UDP port interval",
      )
      .optional(),
    launcherFile: z.string().min(1),
    launcherSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    image: z.string().regex(/^[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64}$/u),
    origin: z.url().refine((value) => {
      const url = new URL(value);
      return (
        ["https:", "http:"].includes(url.protocol) &&
        isIPv4(url.hostname) &&
        value === url.origin
      );
    }),
  })
  .strict();

/** The server explicitly refused to create anything. Transport failures remain uncertain. */
export class NetBirdRefusal extends Error {
  constructor(readonly status: number) {
    super("netbird_api_" + status);
  }
}

type Method = "GET" | "POST" | "DELETE";
type Body = Record<string, unknown>;
const identifier = z.string().regex(/^[a-zA-Z0-9_-]+$/u);
const resource = z.object({ id: identifier }).passthrough();
type Row = z.output<typeof resource>;
const ids = (value: unknown) =>
  z
    .array(z.union([identifier, resource]))
    .parse(value)
    .map((v) => (typeof v === "string" ? v : v.id));
const sole = (value: unknown, id: string) => {
  const list = ids(value);
  return list.length === 1 && list[0] === id;
};
const fail = (reason: string): never => {
  throw new Error("netbird_endpoint_" + reason);
};
const keyEffect = (member: NetworkMember) =>
  "key_" + member.ticketId.replaceAll("-", "");
const exitRoutes = (exit?: ProjectExit) =>
  !exit ? [] : exit.privateNetwork ? [exit, exit.privateNetwork] : [exit];
const memberships = (group: string, exit?: ProjectExit) => [
  group,
  ...exitRoutes(exit).map((route) => route.groupId),
];
const normalize = (s: string) => s.toLowerCase().replace(/\.$/u, "");

/** The isolated project account issues a single-use key. No account token reaches Docker. */
export class NetBirdEndpoints implements EndpointGateway {
  constructor(
    private readonly gatewayId: string,
    readonly managementOrigin: string,
    private readonly configs: Record<string, z.output<typeof endpointConfig>>,
    private readonly claim: (
      networkId: string,
      effect: string,
    ) => Promise<boolean>,
    private readonly call: (
      method: Method,
      path: string,
      body?: Body,
    ) => Promise<unknown>,
    private readonly configuredExits: readonly ProjectExit[] = [],
  ) {}

  exits() {
    return this.configuredExits;
  }

  isolatedNodes() {
    return Object.keys(this.configs).filter((id) => this.configs[id]?.isolated);
  }

  async configuration(nodeId: string) {
    const entry = this.configs[nodeId];
    if (!entry) return undefined;
    const config = endpointConfig.parse(entry);
    const launcher = await readFile(config.launcherFile);
    if (
      !launcher.length ||
      createHash("sha256").update(launcher).digest("hex") !==
        config.launcherSha256
    )
      fail("launcher_mismatch");
    const { isolated, ...rest } = config;
    return { ...rest, ...(isolated && { isolated }), launcher };
  }

  private scope(n: ManagedNetwork) {
    if (
      n.access.gatewayId !== this.gatewayId ||
      n.endpointOrigin !== this.managementOrigin ||
      n.transport !== "endpoint"
    )
      fail("gateway_changed");
  }
  private async list(path: string) {
    return z.array(resource).parse(await this.call("GET", path));
  }
  private async find(path: string, name: string, id?: string) {
    return this.findIn(await this.list(path), name, id);
  }
  private findIn(items: Row[], name: string, id?: string) {
    const rows = items.filter((r) => r.name === name || r.id === id);
    if (
      rows.length > 1 ||
      rows.some((r) => r.name !== name || (id !== undefined && r.id !== id))
    )
      fail("identity_changed");
    return rows[0];
  }
  private async remove(path: string, row: Row) {
    try {
      await this.call("DELETE", path + "/" + row.id);
    } catch {
      if ((await this.list(path)).some((r) => r.id === row.id))
        fail("delete_unknown");
    }
    if ((await this.list(path)).some((r) => r.id === row.id))
      fail("delete_unconfirmed");
  }
  private name(n: ManagedNetwork) {
    return "hitchlet-" + n.id;
  }
  private verifyPolicy(row: Row, group: string) {
    const rules = z.array(z.record(z.string(), z.unknown())).parse(row.rules);
    const rule = rules[0];
    if (
      row.enabled !== true ||
      rules.length !== 1 ||
      !rule ||
      rule.enabled !== true ||
      rule.action !== "accept" ||
      rule.bidirectional !== true ||
      rule.protocol !== "all" ||
      !sole(rule.sources, group) ||
      !sole(rule.destinations, group)
    )
      fail("policy_changed");
  }

  async verifyExit(exit: ProjectExit, projectGroupId?: string) {
    await this.policyScope(projectGroupId, exit);
  }

  private async policyScope(group?: string, exit?: ProjectExit) {
    const groups = await this.list("/groups");
    const all = groups.filter((g) => g.name === "All");
    if (all.length !== 1) return fail("missing_all_group");
    const policies = await this.list("/policies");
    const routerGroups = new Map<string, string>();
    const routes = exitRoutes(exit);
    for (const p of policies) {
      if (p.enabled !== true) continue;
      for (const rule of z
        .array(z.record(z.string(), z.unknown()))
        .parse(p.rules)) {
        if (rule.enabled !== true || rule.action !== "accept") continue;
        const side = [
          ...ids(rule.sources ?? []),
          ...ids(rule.destinations ?? []),
        ];
        if (side.includes(all[0]!.id)) fail("broad_policy");
        if (group && side.includes(group)) this.verifyPolicy(p, group);
        // A shared exit distributes a route, never access between its clients.
        for (const route of routes) {
          if (!side.includes(route.groupId)) continue;
          const targets = ids(rule.destinations ?? []);
          if (
            routerGroups.has(route.groupId) ||
            rule.protocol !== "all" ||
            rule.bidirectional !== true ||
            !sole(rule.sources ?? [], route.groupId) ||
            targets.length !== 1
          )
            fail("exit_policy_changed");
          routerGroups.set(route.groupId, targets[0]!);
        }
      }
    }
    const allId = all[0]!.id;
    const peers = exit
      ? await this.exitScope(exit, groups, allId, group, routerGroups)
      : undefined;
    return { allId, peers };
  }

  private async exitScope(
    exit: ProjectExit,
    groups: Row[],
    allId: string,
    group: string | undefined,
    routerGroups: ReadonlyMap<string, string>,
  ) {
    const expected = exitRoutes(exit);
    const clientIds = expected.map((r) => r.groupId);
    for (const ref of expected) {
      const devices = groups.find(
        (g) => g.id === routerGroups.get(ref.groupId),
      );
      const clients = groups.find((g) => g.id === ref.groupId);
      if (
        !clients ||
        !devices ||
        ref.groupId === allId ||
        ref.groupId === group ||
        clientIds.includes(devices.id) ||
        devices.id === group ||
        devices.id === allId ||
        !sole(devices.peers ?? [], ref.peerId) ||
        clients.resources_count !== 0 ||
        devices.resources_count !== 0
      )
        return fail("exit_group_changed");
    }
    const [peers, routes, resolvers] = await Promise.all([
      this.list("/peers"),
      this.list("/routes"),
      this.list("/dns/nameservers"),
    ]);
    // Distribution is additive. Verify the complete effective set, including
    // any more specific route or DNS suffix distributed by another group.
    const applies = (r: Row) =>
      r.enabled === true &&
      ids(r.groups).some(
        (id) => id === allId || id === group || clientIds.includes(id),
      );
    const effective = routes.filter(applies);
    const dns = resolvers.filter(applies);
    if (effective.length !== expected.length) return fail("exit_route_changed");
    if (dns.length !== expected.length) return fail("exit_dns_changed");
    for (const ref of expected) {
      const gateway = peers.find((peer) => peer.id === ref.peerId);
      if (
        !gateway ||
        gateway.connected !== true ||
        gateway.ip !== ref.ip ||
        !ids(gateway.groups).includes(routerGroups.get(ref.groupId)!)
      )
        fail("exit_unavailable");
      const route = effective.find((r) => r.id === ref.routeId);
      const site = "destination" in ref ? ref : undefined;
      if (
        !route ||
        route.peer !== ref.peerId ||
        route.network !== (site?.destination.cidr ?? "0.0.0.0/0") ||
        route.masquerade !== true ||
        route.skip_auto_apply !== false ||
        !sole(route.groups, ref.groupId)
      )
        fail("exit_route_changed");
      const resolver = dns.find((r) => sole(r.groups, ref.groupId));
      if (
        !resolver ||
        resolver.primary !== !site ||
        (site && resolver.search_domains_enabled === true) ||
        !z
          .array(z.string())
          .refine((domains) =>
            site
              ? domains.length === 1 && normalize(domains[0]!) === site.domain
              : domains.length === 0,
          )
          .safeParse(resolver.domains ?? []).success ||
        !z
          .tuple([
            z.object({
              ip: z.literal(ref.ip),
              port: z.literal(53),
              ns_type: z.literal("udp"),
            }),
          ])
          .safeParse(resolver.nameservers).success
      )
        fail("exit_dns_changed");
    }
    return peers;
  }

  // A one-off auto-group authorizes enrollment, never a full group replacement.
  // Concurrent members may have consumed their own key but not yet confirmed.
  private async projectScope(
    n: ManagedNetwork,
    group: string,
    store: ManagedNetworkStore,
    exit?: ProjectExit,
  ) {
    const { allId, peers: checked } = await this.policyScope(group, exit);
    const peers = checked ?? (await this.list("/peers"));
    const bindings = await store.endpointBindings(n.id);
    const seen = new Set<string>();
    for (const peer of peers) {
      const groups = ids(peer.groups);
      if (!groups.includes(group)) continue;
      const binding = bindings.find((b) => b.hostname === peer.name);
      const expected = memberships(group, binding?.exit);
      if (
        !binding ||
        seen.has(binding.hostname) ||
        (binding.peerId && binding.peerId !== peer.id) ||
        expected.some((id) => !groups.includes(id)) ||
        groups.some((id) => id !== allId && !expected.includes(id))
      )
        fail("unexpected_membership");
      seen.add(String(peer.name));
    }
    return peers;
  }

  private async ensureObject(
    member: NetworkMember,
    store: ManagedNetworkStore,
    kind: "group" | "policy",
    body: Body,
    group?: string,
  ) {
    const n = member.network;
    const path = kind === "group" ? "/groups" : "/policies";
    const id = kind === "group" ? n.projectGroupId : n.projectPolicyId;
    const name = this.name(n);
    let row = await this.find(path, name, id);
    if (!row) {
      await store.assertEndpointActive(member);
      if (id || !(await this.claim(n.id, kind))) return fail("create_unknown");
      try {
        await this.call("POST", path, { name, ...body });
      } catch (error) {
        if (error instanceof NetBirdRefusal) {
          await store.rejectEffect(n.id, kind, error.status);
          throw error;
        }
        /* A lost acknowledgement is resolved by readback, never by resending. */
      }
      row = await this.find(path, name);
    } else if (!id && !n.attempted.includes(kind))
      return fail("unowned_resource");
    if (!row) return fail("create_unknown");
    if (group) this.verifyPolicy(row, group);
    await store.bindProject(n.id, kind, row.id);
    return row.id;
  }

  async provision(
    member: NetworkMember,
    store: ManagedNetworkStore,
  ): Promise<string> {
    const n = member.network;
    this.scope(n);
    const b = member.endpoint;
    if (!b?.workloadId || b.keyId) return fail("enrollment_changed");
    await this.policyScope();
    const group = await this.ensureObject(member, store, "group", {
      peers: [],
    });
    await this.projectScope(n, group, store, b.exit);
    await this.ensureObject(
      member,
      store,
      "policy",
      {
        enabled: true,
        rules: [
          {
            name: this.name(n),
            enabled: true,
            action: "accept",
            bidirectional: true,
            protocol: "all",
            sources: [group],
            destinations: [group],
          },
        ],
      },
      group,
    );
    const name = b.hostname;
    if (
      (await this.find("/peers", name)) ||
      (await this.find("/setup-keys", name))
    )
      return fail("name_conflict");
    await store.assertEndpointActive(member);
    if (!(await this.claim(n.id, keyEffect(member))))
      return fail("key_unknown");
    let created: unknown;
    try {
      created = await this.call("POST", "/setup-keys", {
        name,
        type: "one-off",
        expires_in: 600,
        auto_groups: memberships(group, b.exit),
        usage_limit: 1,
        ephemeral: true,
      });
    } catch (error) {
      if (error instanceof NetBirdRefusal) {
        await store.rejectEffect(n.id, keyEffect(member), error.status);
        throw error;
      }
      /* Never retry signing on a lost response. */
    }
    const key = await this.find("/setup-keys", name);
    if (!key) return fail("key_unknown");
    this.checkKey(key, group, b.exit);
    await store.saveEndpoint(member, { ...b, keyId: key.id }, false);
    const result = z
      .object({ id: identifier, key: z.string().min(1) })
      .safeParse(created);
    if (
      !result.success ||
      result.data.id !== key.id ||
      key.used_times !== 0 ||
      key.revoked !== false
    ) {
      await this.remove("/setup-keys", key);
      return fail("key_unavailable");
    }
    return result.data.key;
  }
  private checkKey(key: Row, group: string, exit?: ProjectExit) {
    const groups = ids(key.auto_groups);
    const expected = memberships(group, exit);
    if (
      key.type !== "one-off" ||
      groups.length !== expected.length ||
      expected.some((id) => !groups.includes(id)) ||
      key.ephemeral !== true ||
      key.usage_limit !== 1
    )
      fail("key_scope_changed");
  }
  private async project(
    n: ManagedNetwork,
    store: ManagedNetworkStore,
    exit?: ProjectExit,
  ) {
    this.scope(n);
    const group = n.projectGroupId;
    if (
      !group ||
      !n.projectPolicyId ||
      !(await this.find("/groups", this.name(n), group))
    )
      return fail("group_unavailable");
    const policy = await this.find(
      "/policies",
      this.name(n),
      n.projectPolicyId,
    );
    if (!policy) return fail("policy_unavailable");
    this.verifyPolicy(policy, group);
    const peers = await this.projectScope(n, group, store, exit);
    return { group, peers };
  }
  private peer(m: NetworkMember, group: string, peers: Row[]) {
    const binding = m.endpoint!;
    const peer = this.findIn(peers, binding.hostname, binding.peerId);
    if (
      peer &&
      (!ids(peer.groups).includes(group) ||
        (binding.address && peer.ip !== binding.address))
    )
      return fail("peer_scope_changed");
    return peer;
  }
  async verify(
    m: NetworkMember,
    proof: Parameters<EndpointGateway["verify"]>[1],
    store: ManagedNetworkStore,
  ) {
    const b = m.endpoint;
    if (
      !b?.keyId ||
      !proof.peerContainerId ||
      proof.peerContainerId === b.workloadId ||
      (b.peerContainerId && b.peerContainerId !== proof.peerContainerId) ||
      !proof.publicKey ||
      !isIPv4(proof.address) ||
      !proof.fqdn ||
      (b.publicKey && b.publicKey !== proof.publicKey) ||
      (b.fqdn && b.fqdn !== proof.fqdn)
    )
      return fail("proof_changed");
    const { group, peers } = await this.project(m.network, store, b.exit);
    const peer = this.peer(m, group, peers);
    if (
      !peer ||
      peer.connected !== true ||
      peer.ip !== proof.address ||
      typeof peer.dns_label !== "string" ||
      normalize(peer.dns_label) !== normalize(proof.fqdn)
    )
      return fail("proof_unverified");
    if (!b.keyRemoved) {
      const key = await this.find("/setup-keys", b.hostname, b.keyId);
      if (!key) return fail("key_missing");
      this.checkKey(key, group, b.exit);
      if (key.used_times !== 1) return fail("key_not_used");
      await this.remove("/setup-keys", key);
    }
    await store.saveEndpoint(
      m,
      {
        ...b,
        peerContainerId: proof.peerContainerId,
        address: proof.address,
        fqdn: proof.fqdn,
        publicKey: proof.publicKey,
        peerId: peer.id,
        keyRemoved: true,
      },
      true,
    );
  }

  async detach(m: NetworkMember, store: ManagedNetworkStore) {
    const n = m.network;
    this.scope(n);
    const b = m.endpoint!;
    if (!n.attempted.includes(keyEffect(m))) return;
    if (!n.projectGroupId) return fail("group_unknown");
    const key = await this.find("/setup-keys", b.hostname, b.keyId);
    if (key) {
      this.checkKey(key, n.projectGroupId, b.exit);
      if (!b.keyId) await store.saveEndpoint(m, { ...b, keyId: key.id }, false);
      await this.remove("/setup-keys", key);
    } else if (!b.keyId) return fail("key_outcome_unknown");
    const peer = this.peer(m, n.projectGroupId, await this.list("/peers"));
    if (peer) await this.remove("/peers", peer);
  }

  async close(n: ManagedNetwork, store: ManagedNetworkStore) {
    this.scope(n);
    if (!n.attempted.length && !n.projectGroupId && !n.projectPolicyId) return;
    const name = this.name(n);
    const group = await this.find("/groups", name, n.projectGroupId);
    if (
      group &&
      (!n.attempted.includes("group") ||
        Number(group.peers_count) !== 0 ||
        Number(group.resources_count) !== 0)
    )
      return fail("group_still_referenced");
    if (group && !n.projectGroupId)
      await store.bindProject(n.id, "group", group.id);
    if (!group && n.attempted.includes("group") && !n.projectGroupId)
      return fail("group_unknown");
    if (n.attempted.includes("policy")) {
      const policy = await this.find("/policies", name, n.projectPolicyId);
      if (policy) {
        this.verifyPolicy(
          policy,
          n.projectGroupId ?? group?.id ?? fail("group_unknown"),
        );
        if (!n.projectPolicyId)
          await store.bindProject(n.id, "policy", policy.id);
        await this.remove("/policies", policy);
      } else if (!n.projectPolicyId) return fail("policy_unknown");
    }
    if (group) await this.remove("/groups", group);
  }
}
