import { expect, it, vi } from "vitest";
import {
  transportSpec,
  projectResolver,
  checkBinding,
  wireProject,
  wireSpec,
} from "../src/project-wire.js";
import { inspectWire, type PeerIO } from "../src/project-peer.js";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
const origin = new URL("https://192.0.2.1");
const outbound = { remoteIpv4: "192.0.2.3", port: 51944 };
const inbound = { ...outbound, bindIpv4: "192.0.2.2" };
const cid = "a".repeat(64),
  peer = "b".repeat(64),
  wire = "c".repeat(64);
it("does not treat Docker's interim resolver as a connected project resolver", () => {
  const own = "100.119.61.104";
  for (const gateway of [
    undefined,
    "192.168.5.1",
    "127.0.0.11",
    "100.118.255.254",
    "100.119.bad",
  ]) {
    expect(projectResolver(own, gateway)).toBe(false);
  }
  expect(projectResolver(own, "100.119.255.254")).toBe(true);
  expect(projectResolver("100.19.61.104", "100.19.255.254")).toBe(false);
});

it("publishes only a configured peer address and keeps the helper unprivileged", () => {
  const a = transportSpec(outbound, origin),
    b = transportSpec(inbound, origin);
  expect(a.host.PortBindings).toBeUndefined();
  expect(b.host.PortBindings).toEqual({
    "51944/udp": [{ HostIp: inbound.bindIpv4, HostPort: "51944" }],
  });
  expect(b.host.NetworkMode).toBe("bridge");
  expect(b.host.CapDrop).toEqual(["ALL"]);
  expect(b.host.CapAdd).toEqual(["NET_ADMIN", "NET_RAW"]);
  expect(() =>
    transportSpec({ ...inbound, bindIpv4: "0.0.0.0" }, origin),
  ).toThrow();
  expect(() =>
    transportSpec({ ...inbound, remoteIpv4: "192.0.2.3\nexit 0" }, origin),
  ).toThrow();
});
it("rejects changed live endpoint mapping even when the configured tuple matches", async () => {
  const host = transportSpec(inbound, origin).host;
  const d = {
    Id: peer,
    State: { Running: true },
    HostConfig: { ...host, Privileged: false },
    NetworkSettings: { Ports: host.PortBindings },
  };
  const io = { request: async () => d, startExec: vi.fn() } as PeerIO;
  await checkBinding(io, peer, inbound);
  d.NetworkSettings.Ports = {
    "51944/udp": [{ HostIp: "192.0.2.7", HostPort: "51944" }],
  };
  await expect(checkBinding(io, peer, inbound)).rejects.toThrow();
});
it("observes a delayed helper only against its recorded PID namespace and generation", async () => {
  const identity = {
    installationId: "i",
    runtimeIdentityId: "r",
    allocationId: "a",
    generation: 3,
  };
  const plan = { identity } as ProvisionPlan;
  const labels = {
    "io.hitchlet.project.mode": "isolated-v1",
    "io.hitchlet.project-peer.workload": cid,
    "io.hitchlet.project-peer.allocation": "a",
    "io.hitchlet.project-peer.runtime": "r",
    "io.hitchlet.project-peer.installation": "i",
    "io.hitchlet.project-peer.generation": "3",
  };
  const io = {
    request: async () => ({
      Id: wire,
      Name: "/hitchlet-wire-" + cid,
      Config: { Labels: labels },
      HostConfig: {
        NetworkMode: "container:" + cid,
        PidMode: "container:" + peer,
      },
    }),
    startExec: vi.fn(),
  } as PeerIO;
  expect(await inspectWire(io, plan, cid, peer)).toBe(wire);
  await expect(inspectWire(io, plan, cid)).rejects.toThrow();
  await expect(inspectWire(io, plan, cid, "d".repeat(64))).rejects.toThrow();
  labels["io.hitchlet.project-peer.generation"] = "2";
  await expect(inspectWire(io, plan, cid, peer)).rejects.toThrow();
});

it("keeps the assigned host port separate from the remote ICE interval", () => {
  const config = {
    ...inbound,
    port: 51946,
    remotePort: 51940,
    remotePortEnd: 51944,
  };
  const { container, host } = transportSpec(config, origin);
  const rules = container.Entrypoint[2]!;
  expect(rules).toContain("-d 192.0.2.3/32 --dport 51940:51944 -j ACCEPT");
  expect(rules).toContain("--dport 51946 ! -s 192.0.2.3/32 -j DROP");
  expect(Object.keys(host.PortBindings!)).toEqual(["51946/udp"]);
  for (const iface of ["wt0", "app0"])
    expect(rules).toContain("PREROUTING -i " + iface + " -j DROP");
  for (const remotePortEnd of [51939, 65536, 51941.5])
    expect(() => transportSpec({ ...config, remotePortEnd }, origin)).toThrow();
  expect(transportSpec(inbound, origin).container.Entrypoint[2]).toContain(
    "--dport 51944 -j ACCEPT",
  );
});

it.each([
  "cancel",
  "resolver",
  "directory",
  "directory-pending",
  "directory-changed",
  "route",
  "ok",
  "retained",
  "foreign",
  "pending",
  "expired",
  "partial",
  "started",
])(
  "checks DNS ownership before recovering a designated exit (%s)",
  async (scenario) => {
    const image = "netbird",
      own = "100.75.1.2",
      address = "100.75.1.3";
    const service = scenario === "retained" || scenario === "foreign";
    const directory = scenario.startsWith("directory")
      ? { domain: "projects.example", address: "100.75.1.4", port: 5353 }
      : undefined;
    const replay = ["pending", "expired", "partial", "started"].includes(
      scenario,
    );
    let waitingChecks = 0;
    const labels = {
      "io.hitchlet.project-peer.installation": "i",
      "io.hitchlet.project-peer.allocation": "a",
      "io.hitchlet.project-peer.generation": "1",
    };
    const config = wireSpec(image, labels, cid, peer);
    let owner: string | undefined;
    let running = false,
      checked = false,
      released = false;
    const io: PeerIO = {
      observed: vi.fn(),
      startExec: vi.fn(),
      async request(method, path) {
        if (method === "POST") {
          if (replay) throw Error("Cannot create or restart a prepared helper");
          if (path === "containers/" + wire + "/kill") running = false;
          else if (path === "containers/" + wire + "/start") running = true;
          else throw Error("Unexpected create");
          return {};
        }
        const State = { Running: true, StartedAt: "1" };
        if (path === "containers/" + cid + "/json")
          return { Id: cid, ResolvConfPath: "/etc/resolv", State };
        if (path === "containers/" + peer + "/json")
          return {
            Id: peer,
            Image: "sha",
            Config: { Labels: { "io.hitchlet.project-peer.workload": cid } },
            State,
          };
        if (path === "containers/" + wire + "/json")
          return {
            Id: wire,
            Name: "/hitchlet-wire-" + cid,
            Image: "sha",
            ResolvConfPath: "/etc/resolv",
            Mounts: [],
            Config: config,
            HostConfig: { ...config.HostConfig, Privileged: false },
            State: { Running: running, Status: running ? "running" : "exited" },
          };
        throw Error(path);
      },
    };
    const run = async (_io: PeerIO, id: string, ...args: string[]) => {
      const text = args.join(" ");
      if (args[0] === "cat") return "nameserver 100.75.255.254";
      if (args[0] === "ip") return "dns dev wt0";
      if (args[0] === "netbird") {
        return JSON.stringify({
          netbirdIp: own + "/16",
          peers: { details: [{ netbirdIp: address, networks: ["0.0.0.0/0"] }] },
          dnsServers: [
            {
              servers: [
                (checked && scenario === "resolver" ? "127.0.0.11" : address) +
                  ":53",
              ],
              enabled: true,
            },
            ...(directory && checked && scenario !== "directory-pending"
              ? [
                  {
                    enabled: true,
                    domains: [directory.domain],
                    servers: [
                      directory.address +
                        ":" +
                        (scenario === "directory-changed"
                          ? 53
                          : directory.port),
                    ],
                  },
                ]
              : []),
          ],
        });
      }
      if (text.includes("-C FORWARD -i app0 -j DROP")) {
        expect(text).toContain("-C PREROUTING -i app0 -j DROP");
        expect(text).toContain("-C PREROUTING -i wt0 -j DROP");
        if (scenario === "partial") throw Error("partial");
      }
      if (text.includes("ip link delete dev project0")) {
        expect(service).toBe(true);
        expect(id).toBe(wire);
        expect(text).toContain("cat /proc/1/net/dev");
        expect(text).toContain("/sys/class/net/project0/ifalias");
        expect(text).toContain("dev project0 type veth");
        expect(text).toContain(" inet " + own + "/32 ");
        expect(text).toContain("iptables -w -C INPUT -i project0");
        owner = text.match(/hitchlet-[a-f0-9]{32}/u)?.[0];
        expect(owner).toBeDefined();
        if (scenario === "foreign") throw Error("foreign");
        return "";
      }
      if (id === wire) {
        if (service)
          expect(text).toContain("ip link set dev project0 alias " + owner);
        else expect(text).not.toContain("project0 alias");
        expect(text).toContain("unreachable default");
        expect(text).toContain("-C OUTPUT ! -o project0");
        const local = "OUTPUT -o lo -d " + own + "/32 -j ACCEPT";
        expect(text).toContain(
          "ip -4 route get " + own + " | grep -Fq 'dev lo'",
        );
        expect(text).toContain("-C " + local);
        expect(text.indexOf("-I " + local)).toBeGreaterThan(
          text.indexOf("-C OUTPUT ! -o project0"),
        );
        expect(text).not.toContain("OUTPUT -o lo -j ACCEPT");
        expect(text).toContain("-C OUTPUT -d 127.0.0.11 -j DROP");
        expect(text).toContain("project0/disable_ipv6");
      }
      if (text.includes("ip rule del pref 0 lookup local")) {
        expect(text).toContain(
          "ip rule add pref 0 from " +
            address +
            "/32 to " +
            own +
            "/32 iif wt0 ipproto udp sport 53 lookup local",
        );
        if (directory)
          expect(text).toContain(
            `ip rule add pref 0 from ${directory.address}/32 to ${own}/32 iif wt0 ipproto udp sport ${directory.port} lookup local`,
          );
        expect(text).toContain("-i app0 ! -o wt0 -j DROP");
        expect(text).toContain(
          "-o app0 ! -s 100.75.0.0/16 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP",
        );
      }
      if (text.includes("-C PREROUTING -i app0 -j HITCHLET_EXIT")) {
        expect(text).toContain(
          "route get " +
            own +
            " from " +
            address +
            ' iif wt0 ipproto udp sport 53 | grep -Fq "dev lo"',
        );
        expect(text).toContain(
          "route get " + own + ' from 192.0.2.1 iif wt0 | grep -Fq "dev app0"',
        );
        expect(text).toContain(
          "from " + own + ' iif app0 | grep -Fq "dev wt0"',
        );
        if (directory)
          expect(text).toContain(
            `route get ${own} from ${directory.address} iif wt0 ipproto udp sport ${directory.port} | grep -Fq "dev lo"`,
          );
        checked = true;
        if (scenario === "route") throw Error("route");
      }
      if (text.includes("-D PREROUTING -i app0")) released = true;
      return "";
    };
    const pending = wireProject(
      io,
      run,
      peer,
      cid,
      own,
      image,
      async () => {
        if (checked && scenario === "cancel") throw Error("cancel");
        if (checked && scenario === "expired") throw Error("expired");
      },
      labels,
      wire,
      false,
      { address, deny: [], projectResolver: directory },
      service,
      replay
        ? async () => {
            waitingChecks++;
            if (checked && scenario === "started") throw Error("started");
          }
        : undefined,
    );
    const success = [
      "ok",
      "retained",
      "pending",
      "directory",
      "directory-pending",
    ].includes(scenario);
    if (success) await pending;
    else
      await expect(pending).rejects.toThrow(
        scenario === "resolver" || scenario === "directory-changed"
          ? "exit or DNS"
          : scenario,
      );
    expect(checked).toBe(!["foreign", "partial"].includes(scenario));
    if (scenario === "pending") expect(waitingChecks).toBe(2);
    expect(released).toBe(success);
    expect(running).toBe(false);
  },
);
