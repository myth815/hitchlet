import { it, expect, vi } from "vitest";
import type {
  ProvisionPlan,
  ProjectEndpoint,
} from "@hitchlet/execution-contract";
import {
  assertExitStatus,
  assertProjectExit,
  exitFilter,
  privateRoute,
} from "../src/project-exit.js";
import { preparePeer, type PeerIO } from "../src/project-peer.js";

const address = "100.75.0.7";
const endpoint: ProjectEndpoint = {
  exit: { name: "test-a", address },
  isolated: { remoteIpv4: "192.0.2.9", port: 51820 },
  launcher: new Uint8Array(),
  hostname: "workspace",
  origin: "https://192.0.2.1",
  image: "netbirdio/netbird@sha256:" + "a".repeat(64),
  enroll: vi.fn(),
  confirm: vi.fn(),
};
const plan = {
  resolved: {
    network: {
      exit: "test-a",
      mode: "isolated_bridge",
      enforcement: "docker_iptables",
      ipv6: "disabled",
      allowedIngressSourceCidrs: [],
      allowedEgress: [],
      managementDenyRules: [],
    },
  },
} as unknown as ProvisionPlan;

it("requires the frozen exit in a dedicated single-workspace endpoint", async () => {
  const { isolated, ...shared } = endpoint;
  const { exit, ...other } = endpoint;
  expect(() => assertProjectExit(plan, endpoint)).not.toThrow();
  expect(() => assertProjectExit(plan)).toThrow("Designated exit");
  const io: PeerIO = { request: vi.fn(), startExec: vi.fn() };
  for (const changed of [
    shared,
    other,
    { ...endpoint, exit: { name: "test-b", address } },
  ]) {
    await expect(
      preparePeer(io, plan, "a".repeat(64), changed, vi.fn()),
    ).rejects.toThrow("Designated exit");
  }
  expect(io.request).not.toHaveBeenCalled();
  expect(endpoint.enroll).not.toHaveBeenCalled();
  expect(() =>
    assertProjectExit(
      { ...plan, containerGroup: {} as ProvisionPlan["containerGroup"] },
      endpoint,
    ),
  ).toThrow("Designated exit");
  const { exit: _name, ...plain } = plan.resolved.network;
  expect(() =>
    assertProjectExit(
      { ...plan, resolved: { ...plan.resolved, network: plain } },
      endpoint,
    ),
  ).toThrow("Designated exit");
});
const gateway = {
  netbirdIp: address,
  status: "Idle",
  networks: ["::/0", "0.0.0.0/0"],
};
const peer = { netbirdIp: "100.75.0.8", networks: null };
const dns = {
  servers: [address + ":53"],
  domains: null,
  enabled: true,
  error: "",
};
it("accepts a single lazy default route with matching primary DNS", () => {
  for (const status of ["Idle", "Connected"]) {
    expect(() =>
      assertExitStatus(
        {
          peers: { details: [peer, { ...gateway, status }] },
          dnsServers: [dns],
        },
        address,
      ),
    ).not.toThrow();
  }
});
it.each([
  [[], [dns]],
  [[peer], [dns]],
  [[{ ...gateway, netbirdIp: peer.netbirdIp }], [dns]],
  [[gateway, { ...gateway, netbirdIp: peer.netbirdIp }], [dns]],
  [[gateway, { ...peer, networks: ["8.0.0.0/8"] }], [dns]],
  [[{ ...gateway, networks: ["::/0"] }], [dns]],
  [[gateway], []],
  [[gateway], [{ ...dns, enabled: false }]],
  [[gateway], [{ ...dns, domains: ["example.test"] }]],
  [[gateway], [{ ...dns, servers: ["127.0.0.11:53"] }]],
  [[gateway], [{ ...dns, servers: [address + ":53", "192.168.0.1:53"] }]],
  [[gateway], [dns, { ...dns, servers: ["8.8.8.8:53"] }]],
])(
  "refuses a missing, stale, or competing route or resolver %#",
  (details, dnsServers) => {
    expect(() =>
      assertExitStatus({ peers: { details }, dnsServers }, address),
    ).toThrow("exit or DNS");
  },
);

it("blocks private and protected destinations while preserving the exact overlay and its resolver", () => {
  const policy = {
    address,
    deny: [
      { protocol: "tcp" as const, cidr: "8.8.8.8/32", ports: [80, 443] },
      { protocol: "udp" as const, cidr: "8.8.4.0/24", ports: "any" as const },
      { protocol: "any" as const, cidr: "1.1.1.1/32", ports: "any" as const },
    ],
  };
  for (const check of [false, true]) {
    const rules = exitFilter("100.75.0.0/16", policy, check);
    expect(rules).toContain("PREROUTING -i app0 -j HITCHLET_EXIT");
    expect(rules).toContain("HITCHLET_EXIT -d " + address + " -j DROP");
    expect(rules).not.toContain(address + " -p udp --dport 53 -j RETURN");
    expect(rules).toContain("FORWARD -o app0 -s " + address + " -j DROP");
    expect(rules.indexOf(address + " -j DROP")).toBeLessThan(
      rules.indexOf("100.75.0.0/16 -j RETURN"),
    );
    expect(rules.indexOf("100.75.0.0/16 -j RETURN")).toBeLessThan(
      rules.indexOf("100.64.0.0/10 -j DROP"),
    );
    for (const target of [
      "10.0.0.0/8",
      "192.168.0.0/16",
      "169.254.0.0/16",
      "8.8.8.8/32 -p tcp --dport 443",
      "8.8.8.8/32 -p tcp --dport 80",
      "8.8.4.0/24 -p udp",
      "1.1.1.1/32",
    ]) {
      expect(rules).toContain(
        (check ? "-C" : "-A") + " HITCHLET_EXIT -d " + target + " -j DROP",
      );
    }
  }
  for (const cidr of ["10.0.0.1/43", "10.0.0.1/32\nexit 0", "bad/4", "::/0"]) {
    expect(() =>
      exitFilter(
        "100.75.0.0/16",
        { address, deny: [{ cidr, protocol: "any", ports: "any" }] },
        false,
      ),
    ).toThrow();
  }
});

const site = {
  address: "100.75.1.7",
  domain: "corp.test",
  destination: { cidr: "172.31.1.8/32", protocol: "tcp", ports: [443] },
} as const;

it("requires both selected peers and their exact DNS scopes on the delivered endpoint", () => {
  const service = {
    netbirdIp: site.address,
    networks: [site.destination.cidr],
  };
  const resolver = {
    ...dns,
    domains: [site.domain],
    servers: [site.address + ":53"],
  };
  const read = (routes: unknown[], dnsServers: unknown[]) =>
    assertExitStatus(
      {
        peers: { details: [gateway, peer, ...routes] },
        dnsServers: [dns, ...dnsServers],
      },
      address,
      site,
    );
  read([service], [resolver]);
  expect(() => read([], [resolver])).toThrow();
  expect(() =>
    read([{ ...service, networks: ["172.31.0.0/16"] }], [resolver]),
  ).toThrow();
  for (const entry of [
    { enabled: false },
    { domains: [] },
    { domains: ["corp.test", "test"] },
    { servers: [address + ":53"] },
  ])
    expect(() => read([service], [{ ...resolver, ...entry }])).toThrow();
});

it("limits private traffic to an exact service after management denials and blocks fallback on route or DNS withdrawal", () => {
  const policy = {
    address,
    privateNetwork: site,
    deny: [{ protocol: "any", cidr: "172.31.1.1/32", ports: "any" }],
  } as const;
  for (const check of [false, true]) {
    const rules = exitFilter("100.75.0.0/16", policy, check);
    const service = rules.indexOf("172.31.1.8/32 -p tcp --dport 443 -j RETURN");
    expect(rules).toContain("172.31.1.1/32 -j DROP");
    expect(service).toBeGreaterThan(rules.indexOf("172.31.1.1/32 -j DROP"));
    expect(service).toBeLessThan(rules.indexOf("172.16.0.0/12 -j DROP"));
    expect(rules).toContain(site.address + " -j DROP");
    for (const protocol of ["udp", "tcp"]) {
      expect(rules).toContain(
        (check ? "-C OUTPUT" : "-I OUTPUT 2") +
          " -o wt0 -d " +
          address +
          " -p " +
          protocol +
          " --dport 53 -m string --algo kmp --icase --hex-string '|04636f7270047465737400|' -j DROP",
      );
    }
    const route = privateRoute(policy, "100.75.0.5", check);
    expect(route).toContain(
      "to 172.31.1.8 iif app0 lookup netbird suppress_prefixlength 31",
    );
    expect(route).toContain("to 172.31.1.8 iif app0 unreachable");
  }
  expect(privateRoute({ address, deny: [] }, "100.75.0.5", false)).toBe("");
});
