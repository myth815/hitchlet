import { it, expect, vi } from "vitest";
import type {
  ProvisionPlan,
  ProjectEndpoint,
} from "@hitchlet/execution-contract";
import {
  assertExitStatus,
  assertProjectExit,
  exitFilter,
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
