import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  DeveloperBinding,
  DirectoryGateway,
  DirectoryResourceId,
  ManagedNetwork,
  ManagedNetworkStore,
  NetworkMember,
  Publication,
  ProjectZone,
  ServiceRecord,
} from "@hitchlet/resources/managed-network";

import {
  NetBirdObjects,
  NetBirdRefusal,
  identifier,
  ids as idList,
  type Row as Native,
  type Call,
} from "./netbird-objects.js";
export const directoryConfig = z
  .object({
    domain: z
      .hostname()
      .max(140)
      .toLowerCase()
      .refine((name) => name.includes(".") && !name.endsWith(".")),
    negativeResolver: z
      .object({
        ip: z.ipv4().refine((ip) => ip !== "0.0.0.0"),
        port: z.number().int().min(1).max(65535),
      })
      .strict()
      .optional(),
    developers: z
      .record(
        z.uuid(),
        z.object({ enrollmentId: z.uuid(), peerId: identifier }).strict(),
      )
      .optional(),
  })
  .strict()
  .refine((c) => {
    const devices = Object.values(c.developers ?? {});
    return (
      new Set(devices.map((d) => d.peerId)).size === devices.length &&
      new Set(devices.map((d) => d.enrollmentId)).size === devices.length
    );
  }, "Each registered development device has one owner");
export type DirectoryConfig = z.output<typeof directoryConfig>;
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  new Set(a).size === a.length &&
  new Set(b).size === b.length &&
  b.every((x) => a.includes(x));
function trackedPeers(zone: ProjectZone) {
  return new Set([
    ...(zone.uncertainPeers ?? []),
    ...[...zone.assigned, ...(zone.pending ?? [])].map((d) => d.peerId),
  ]);
}
function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw Error("netbird_directory_identity_changed");
}
function memberName(m: NetworkMember, domain: string) {
  // A member name is stable across repairs without disclosing a ticket ID to another user.
  return (
    "w-" +
    createHash("sha256")
      .update(m.network.id + "/" + m.ticketId)
      .digest("hex")
      .slice(0, 32) +
    "." +
    domain
  );
}
function nameOf(n: ManagedNetwork) {
  return "hitchlet-devices-" + n.id;
}
const zones = "/dns/zones";
const nameservers = "/dns/nameservers";
function frozenTarget(zone: ProjectZone) {
  const server = zone.negativeResolver;
  if (!server) return undefined;
  return {
    domain: zone.domain.slice(zone.domain.indexOf(".") + 1),
    address: server.ip,
    port: server.port,
  };
}
function resolverBody(project: string, zone: ProjectZone) {
  const target = frozenTarget(zone);
  requireMatch(target);
  return {
    // The first label contains the full project UUID. NetBird caps names at 40.
    name: "h-dns-" + zone.domain.slice(2, zone.domain.indexOf(".")),
    description: "Hitchlet project DNS " + zone.domain,
    enabled: true,
    primary: false,
    search_domains_enabled: false,
    domains: [target.domain],
    groups: [project, ...(zone.groupId ? [zone.groupId] : [])],
    nameservers: [{ ip: target.address, port: target.port, ns_type: "udp" }],
  } as const;
}
function verifyResolver(row: Native, body: ReturnType<typeof resolverBody>) {
  const server = body.nameservers[0];
  requireMatch(
    row.description === body.description &&
      row.enabled === true &&
      row.primary === false &&
      row.search_domains_enabled === false &&
      same(idList(row.groups), body.groups) &&
      z.tuple([z.literal(body.domains[0])]).safeParse(row.domains).success &&
      z
        .tuple([
          z.object({
            ip: z.literal(server.ip),
            port: z.literal(server.port),
            ns_type: z.literal("udp"),
          }),
        ])
        .safeParse(row.nameservers).success,
  );
}
function overlaps(parent: string, other: string) {
  const domain = other.toLowerCase().replace(/^\*\./u, "").replace(/\.$/u, "");
  return (
    domain === parent ||
    domain.endsWith("." + parent) ||
    parent.endsWith("." + domain)
  );
}
const record = z.object({
  id: identifier,
  type: z.enum(["A", "CNAME"]),
  name: z.string(),
  content: z.string(),
  ttl: z.number(),
});
function matches(row: Native, expected: Omit<ServiceRecord, "id">) {
  return (
    row.type === expected.type &&
    row.name === expected.name &&
    row.content === expected.content &&
    row.ttl === 15
  );
}
export function verifyDevicePolicy(
  policy: Native,
  source: string,
  destination: string,
) {
  const [rule] = z
    .tuple([z.record(z.string(), z.unknown())])
    .parse(policy.rules);
  requireMatch(
    policy.enabled === true &&
      rule.enabled === true &&
      rule.bidirectional === true &&
      rule.action === "accept" &&
      rule.protocol === "all" &&
      same(idList(rule.sources), [source]) &&
      same(idList(rule.destinations), [destination]),
  );
}

export class NetBirdDirectory
  extends NetBirdObjects
  implements DirectoryGateway
{
  readonly developers: Record<string, DeveloperBinding>;
  constructor(
    private readonly gatewayId: string,
    private readonly origin: string,
    call: Call,
    private readonly claim: (
      networkId: string,
      effect: string,
    ) => Promise<boolean>,
    private readonly config?: DirectoryConfig,
  ) {
    super(call);
    this.developers = Object.fromEntries(
      Object.entries(config?.developers ?? {}).map(([consumerId, value]) => [
        consumerId,
        { consumerId, ...value },
      ]),
    );
  }
  projectResolver(network: ManagedNetwork) {
    if (network.zone) return frozenTarget(network.zone);
    if (!this.config?.negativeResolver) return undefined;
    const {
      domain,
      negativeResolver: { ip, port },
    } = this.config;
    return { domain, address: ip, port };
  }

  // Exempt only our exact, persisted split resolver. Routes, primary DNS and
  // any extra distribution remain subject to the caller's original checks.
  otherResolvers(
    rows: Native[],
    project: string | undefined,
    zone: ProjectZone | undefined,
    forbidden: readonly string[],
    site?: string,
  ) {
    if (!zone?.negativeResolver || !project) return rows;
    const body = resolverBody(project, zone);
    requireMatch(!site || !overlaps(body.domains[0], site));
    if (!zone.nameserverId) return rows;
    requireMatch(!body.groups.some((g) => forbidden.includes(g)));
    const own = this.findIn(rows, body.name, zone.nameserverId);
    requireMatch(own);
    verifyResolver(own, body);
    return rows.filter((r) => r !== own);
  }
  private scope(n: ManagedNetwork) {
    requireMatch(
      n.access.gatewayId === this.gatewayId &&
        n.endpointOrigin === this.origin &&
        n.transport === "endpoint" &&
        n.projectGroupId,
    );
    return n.projectGroupId;
  }
  private checkZone(row: Native, n: ManagedNetwork, zone: ProjectZone) {
    const targets = [this.scope(n), ...(zone.groupId ? [zone.groupId] : [])];
    requireMatch(
      row.enabled === true &&
        row.enable_search_domain === false &&
        row.domain === zone.domain &&
        same(idList(row.distribution_groups), targets),
    );
  }

  // Use the existing network effect claims for all remote creates, even the
  // first record. A lost response can be resolved by ID and exact readback.
  private async ensure(
    m: NetworkMember,
    store: ManagedNetworkStore,
    path: string,
    effect: string,
    id: string | undefined,
    body: Record<string, unknown> & { name: string },
    check?: (rows: Native[], own: Native | undefined) => Promise<void>,
  ) {
    const current = await store.get(m.network.id);
    requireMatch(current?.state === "open");
    const lookup = async () => {
      const rows = await this.list(path);
      const own = this.findIn(rows, body.name, id);
      await check?.(rows, own);
      return own;
    };
    let found = await lookup();
    if (found) {
      requireMatch(current.attempted.includes(effect));
      return found;
    }
    await store.assertEndpointActive(m);
    requireMatch(!id && (await this.claim(m.network.id, effect)));
    try {
      await this.call("POST", path, body);
    } catch (error) {
      if (error instanceof NetBirdRefusal) {
        await store.rejectEffect(m.network.id, effect, error.status);
        throw error;
      }
    }
    found = await lookup();
    requireMatch(found);
    return found;
  }
  private async prepare(m: NetworkMember, store: ManagedNetworkStore) {
    let n = m.network;
    const group = this.scope(n);
    requireMatch(this.config);
    const domain = "n-" + n.id.replaceAll("-", "") + "." + this.config.domain;
    let zone: ProjectZone = n.zone ?? {
      domain,
      assigned: [],
      ...(this.config.negativeResolver && {
        negativeResolver: this.config.negativeResolver,
      }),
    };
    requireMatch(zone.domain === domain);
    const save = async (next: ProjectZone) => {
      await store.saveZone(n, next);
      zone = next;
      n = { ...n, zone };
    };
    if (!n.zone) await save(zone);
    // A delayed POST already carries the original distribution groups. Do not
    // add a newly configured developer group to that scope during recovery.
    const distributed =
      zone.zoneId ||
      zone.nameserverId ||
      n.attempted.includes("directory_zone") ||
      n.attempted.includes("directory_nameserver");
    if (zone.groupId || (!distributed && Object.keys(this.developers).length)) {
      const name = nameOf(n);
      const devices = await this.ensure(
        m,
        store,
        "/groups",
        "directory_devices",
        zone.groupId,
        { name, peers: [] },
      );
      requireMatch(devices.resources_count === 0 && devices.id !== group);
      if (!zone.groupId) {
        requireMatch(devices.peers_count === 0);
        await save({ ...zone, groupId: devices.id });
      }
      const policy = await this.ensure(
        m,
        store,
        "/policies",
        "directory_policy",
        zone.policyId,
        {
          name,
          enabled: true,
          rules: [
            {
              name,
              enabled: true,
              action: "accept",
              bidirectional: true,
              protocol: "all",
              sources: [devices.id],
              destinations: [group],
            },
          ],
        },
      );
      verifyDevicePolicy(policy, devices.id, group);
      if (!zone.policyId) await save({ ...zone, policyId: policy.id });
    }
    if (zone.negativeResolver) {
      const body = resolverBody(group, zone);
      let all: string | undefined;
      const server = await this.ensure(
        m,
        store,
        nameservers,
        "directory_nameserver",
        zone.nameserverId,
        body,
        async (rows, own) => {
          // Equal suffixes on disjoint projects may coexist. Never intercept
          // another private suffix or race a resolver on the same clients.
          for (const r of rows) {
            if (
              r === own ||
              !r.enabled ||
              !z
                .array(z.string())
                .parse(r.domains ?? [])
                .some((d) => overlaps(body.domains[0], d))
            )
              continue;
            all ??= (await this.list("/groups")).find(
              (g) => g.name === "All",
            )?.id;
            requireMatch(
              all &&
                !idList(r.groups).some(
                  (g) => g === all || body.groups.includes(g),
                ),
            );
          }
        },
      );
      verifyResolver(server, body);
      if (!zone.nameserverId) await save({ ...zone, nameserverId: server.id });
    }
    const entry = await this.ensure(
      m,
      store,
      zones,
      "directory_zone",
      zone.zoneId,
      {
        name: "hitchlet-zone-" + n.id,
        domain,
        enabled: true,
        enable_search_domain: false,
        distribution_groups: [group, ...(zone.groupId ? [zone.groupId] : [])],
      },
    );
    this.checkZone(entry, n, zone);
    if (!zone.zoneId) await save({ ...zone, zoneId: entry.id });
    return { zone, id: entry.id };
  }
  private key(m: NetworkMember, name: string) {
    return (
      "dns_" +
      createHash("sha256")
        .update(
          m.ticketId +
            "/" +
            m.endpoint!.allocationId +
            "/" +
            m.endpoint!.generation +
            "/" +
            name,
        )
        .digest("hex")
    );
  }
  async publish(m: NetworkMember, store: ManagedNetworkStore) {
    const binding = m.endpoint;
    requireMatch(
      binding?.address &&
        binding.peerId &&
        (binding.isolated || (binding.guest === "macos" && !binding.hyperv)),
    );
    const { zone, id } = await this.prepare(m, store);
    const root = memberName(m, zone.domain);
    const path = zones + "/" + id + "/records";
    const previous = binding.publication;
    requireMatch(
      !previous || (previous.hostname === root && previous.zoneId === id),
    );
    const registered = new Map<string, ServiceRecord>();
    const bind = async (
      name: string,
      type: ServiceRecord["type"],
      content: string,
    ) => {
      const old = previous?.records.find((e) => e.name === name);
      const body = { name, type, content, ttl: 15 };
      const found = await this.ensure(
        m,
        store,
        path,
        this.key(m, name),
        old?.id,
        body,
      );
      requireMatch(matches(found, body));
      registered.set(name, record.parse(found));
    };
    await bind(root, "A", binding.address);
    const services: Publication["services"] = [];
    for (const svc of m.services ?? []) {
      if (svc.alias) {
        const name = svc.alias + "." + zone.domain;
        const old = previous?.services.find((s) => s.alias === svc.alias);
        const occupied = this.findIn(await this.list(path), name);
        if (
          old?.aliasConflict ||
          (!old && occupied && occupied.content !== root)
        ) {
          services.push({ ...svc, aliasConflict: true });
          continue;
        }
        if (!registered.has(name)) await bind(name, "CNAME", root);
      }
      services.push(svc);
    }
    const publication = {
      hostname: root,
      zoneId: id,
      records: [...registered.values()],
      services,
    };
    if (previous)
      requireMatch(JSON.stringify(publication) === JSON.stringify(previous));
    await store.assertEndpointActive(m);
    if (!previous)
      await store.saveEndpoint(m, { ...binding, publication }, true);
  }

  async withdraw(m: NetworkMember, store: ManagedNetworkStore) {
    const n = m.network,
      zone = n.zone;
    const b = m.endpoint;
    if (!b || !zone?.zoneId || !b.address) return;
    this.scope(n);
    const z = this.findIn(
      await this.list(zones),
      "hitchlet-zone-" + n.id,
      zone.zoneId,
    );
    if (!z) return;
    this.checkZone(z, n, zone);
    const host = memberName(m, zone.domain);
    const path = zones + "/" + zone.zoneId + "/records";
    const entries = await this.list(path);
    const names = new Set(
      (m.services ?? []).flatMap((s) =>
        s.alias ? [s.alias + "." + zone.domain] : [],
      ),
    );
    names.add(host);
    const retiring: Native[] = [];
    for (const name of names) {
      if (!n.attempted.includes(this.key(m, name))) continue;
      const saved = b.publication?.records.find((r) => r.name === name);
      const actual = this.findIn(entries, name);
      // A failed request can commit after this GET. Do not detach the member
      // until a previously unknown create has an authoritative receipt.
      if (!actual) {
        if (!saved) throw Error("netbird_directory_record_unknown");
        continue;
      }
      // A successfully retired alias may have been rebound since an interrupted return.
      if (saved && saved.id !== actual.id) continue;
      requireMatch(
        matches(actual, {
          name,
          type: name === host ? "A" : "CNAME",
          content: name === host ? b.address : host,
        }),
      );
      retiring.push(actual);
    }
    if (!b.publication && retiring.length) {
      // Pin every partial publication before the first DELETE so a restart
      // can distinguish a successful removal from a delayed POST.
      requireMatch(m.released);
      await store.saveEndpoint(
        m,
        {
          ...b,
          publication: {
            zoneId: zone.zoneId,
            hostname: host,
            records: retiring.map((r) => record.parse(r)),
            services: [],
          },
        },
        false,
      );
    }
    for (const row of retiring) await this.remove(path, row);
  }

  private async group(n: ManagedNetwork, zone: ProjectZone) {
    const row = this.findIn(
      await this.list("/groups"),
      nameOf(n),
      zone.groupId,
    );
    requireMatch(row && row.id === zone.groupId && row.resources_count === 0);
    const ids = idList(row.peers ?? []);
    requireMatch(row.peers_count === ids.length);
    return ids;
  }
  async devices(
    n: ManagedNetwork,
    store: ManagedNetworkStore,
    desired: readonly DeveloperBinding[],
  ) {
    const project = this.scope(n),
      zone = n.zone;
    requireMatch(zone?.groupId && zone.policyId && zone.zoneId);
    const policy = this.findIn(
      await this.list("/policies"),
      nameOf(n),
      zone.policyId,
    );
    requireMatch(policy);
    verifyDevicePolicy(policy, zone.groupId, project);
    const members = await this.group(n, zone);
    const allowed = trackedPeers(zone);
    requireMatch(members.every((id) => allowed.has(id)));
    const retained = desired.filter((d) => members.includes(d.peerId));
    // A temporary observation gap may preserve a confirmed device, never add it back.
    const { active } = await store.projectMembership(n.id);
    const incoming = desired.filter(
      (d) => !members.includes(d.peerId) && active.has(d.consumerId),
    );
    const scope = [zone.groupId, project];
    // Withdraw first. A new device awaiting validation cannot delay a return.
    if (incoming.length && members.length === retained.length) {
      const [peers, policies, routes, resolvers, groups] = await Promise.all(
        ["/peers", "/policies", "/routes", "/dns/nameservers", "/groups"].map(
          (p) => this.list(p),
        ),
      );
      const all = groups!.find((g) => g.name === "All")?.id;
      requireMatch(all);
      for (const x of policies!) {
        if (!x.enabled || x.id === policy.id) continue;
        for (const r of z
          .array(z.record(z.string(), z.unknown()))
          .parse(x.rules)) {
          if (r.enabled && r.action === "accept")
            requireMatch(
              ![
                ...idList(r.sources ?? []),
                ...idList(r.destinations ?? []),
              ].some((v) => v === zone.groupId || v === all),
            );
        }
      }
      const others = this.otherResolvers(resolvers!, project, zone, [all]);
      for (const r of [...routes!, ...others])
        if (r.enabled)
          requireMatch(
            !idList(r.groups).some((v) => v === zone.groupId || v === all),
          );
      for (const binding of incoming) {
        const peer = peers!.find((p) => p.id === binding.peerId);
        if (
          !peer ||
          !peer.connected ||
          idList(peer.groups).some((v) => scope.includes(v)) ||
          (await store.developerStatus(binding.enrollmentId)) !== "online"
        )
          continue;
        retained.push(binding);
      }
    }
    retained.sort((a, b) => a.consumerId.localeCompare(b.consumerId));
    const ids = retained.map((d) => d.peerId);
    const { pending: prior, ...confirmed } = zone;
    // A previous PUT without a receipt might still replace this entire group.
    // Keep its ownership for later reconciliation, even when this read is empty.
    const base = prior
      ? { ...confirmed, uncertainPeers: [...allowed] }
      : confirmed;
    let current = n;
    if (!same(members, ids)) {
      const pending = { ...base, pending: retained };
      await store.saveZone(n, pending);
      current = { ...n, zone: pending };
      const live = await store.projectMembership(n.id);
      requireMatch(
        retained.every(
          (b) =>
            live.active.has(b.consumerId) ||
            (live.uncertain.has(b.consumerId) &&
              members.includes(b.peerId) &&
              zone.assigned.some(
                (d) =>
                  d.consumerId === b.consumerId &&
                  d.enrollmentId === b.enrollmentId &&
                  d.peerId === b.peerId,
              )),
        ),
      );
      try {
        await this.call("PUT", "/groups/" + zone.groupId, {
          name: nameOf(n),
          peers: ids,
        });
      } catch {
        /* read the exact membership before confirming */
      }
      requireMatch(same(await this.group(n, zone), ids));
    }
    if (
      zone.pending ||
      current !== n ||
      JSON.stringify(retained) !== JSON.stringify(zone.assigned)
    )
      await store.saveZone(current, { ...base, assigned: retained });
  }

  async close(n: ManagedNetwork, store: ManagedNetworkStore) {
    const zone = n.zone;
    if (!zone) return;
    const project = this.scope(n);
    let snapshot = { ...n, zone };
    const retire = async (
      path: string,
      row: Native,
      field: DirectoryResourceId,
    ) => {
      // A delayed create may first appear here. Keep its verified identity
      // before DELETE so a lost reply can be reconciled against an empty list.
      if (!snapshot.zone[field]) {
        await store.recordDirectoryWithdrawal(snapshot, field, row.id);
        snapshot = { ...snapshot, zone: { ...snapshot.zone, [field]: row.id } };
      }
      await this.remove(path, row);
    };
    const owned = async (
      path: string,
      name: string,
      effect: string,
      id?: string,
    ) => {
      if (!n.attempted.includes(effect)) {
        requireMatch(!id);
        return undefined;
      }
      const current = this.findIn(await this.list(path), name, id);
      requireMatch(current || id);
      return current;
    };
    const z = await owned(
      zones,
      "hitchlet-zone-" + n.id,
      "directory_zone",
      zone.zoneId,
    );
    if (z) {
      this.checkZone(z, n, zone);
      requireMatch(
        (await this.list(zones + "/" + z.id + "/records")).length === 0,
      );
      await retire(zones, z, "zoneId");
    }
    if (zone.negativeResolver) {
      const body = resolverBody(project, zone);
      const server = await owned(
        nameservers,
        body.name,
        "directory_nameserver",
        zone.nameserverId,
      );
      if (server) {
        verifyResolver(server, body);
        await retire(nameservers, server, "nameserverId");
      }
    }
    const name = nameOf(n);
    const policy = await owned(
      "/policies",
      name,
      "directory_policy",
      zone.policyId,
    );
    if (policy) {
      requireMatch(zone.groupId);
      verifyDevicePolicy(policy, zone.groupId, project);
      await retire("/policies", policy, "policyId");
    }
    const group = await owned(
      "/groups",
      name,
      "directory_devices",
      zone.groupId,
    );
    if (group) {
      requireMatch(group.resources_count === 0 && group.id !== project);
      if (group.peers_count !== 0) {
        // A superseded PUT may have reached the retired group. Its policy
        // has already been deleted. Never remove an unrelated device.
        const members = await this.group(n, zone);
        const tracked = trackedPeers(zone);
        requireMatch(members.every((peer) => tracked.has(peer)));
        await this.call("PUT", "/groups/" + group.id, {
          name,
          peers: [],
        }).catch(() => undefined);
        requireMatch((await this.group(n, zone)).length === 0);
      }
      await retire("/groups", group, "groupId");
    }
  }
}
