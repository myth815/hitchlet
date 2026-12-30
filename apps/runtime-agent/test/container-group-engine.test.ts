// Synthetic local Engine/sysfs facts only; no Docker, TUN or host commands run.
import { access, readdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeNetworkPlanSchema } from "@hitchlet/contracts/internal";
import { LocalEngine } from "../src/engine.js";

const command = vi.hoisted(() => vi.fn());
vi.mock("../src/command-exec.js", () => ({
  runFixedCommand: command,
  isFixedCommandTimeout: () => false,
}));
vi.mock("node:fs/promises", () => ({
  access: vi.fn(async () => {}),
  readdir: vi.fn(async () => []),
  readFile: vi.fn(async () => "1\n"),
  writeFile: vi.fn(),
}));

const plan = runtimeNetworkPlanSchema.parse({
  installationId: "install",
  runtimeIdentityId: "runtime",
  nativeEngineId: "engine",
  allocationId: "allocation",
  generation: 1,
  operationId: "operation",
  controlVersion: 1,
  networkId: "network",
  networkName: "owned-bridge",
  networkSubnet: "172.30.77.0/24",
  containerIds: ["workload", "gateway"],
  bridgeInterface: "br-fixture",
  bridgeGateway: "172.30.77.1",
  userlandProxy: false,
  publishedPorts: [],
  grantId: "grant",
  networkRevisionId: "revision",
  frozenDenyRevisionId: "deny",
  effectiveDenyRevisionId: "deny",
  ingressSourceCidrs: [],
  egress: [],
  managementDeny: [],
  expectedRulesetHash: "sha256:" + "a".repeat(64),
  memberLinks: [
    {
      fromContainerId: "gateway",
      toContainerId: "workload",
      fromIpv4: "172.30.77.3",
      toIpv4: "172.30.77.2",
      protocol: "tcp",
      ports: [3000],
    },
  ],
});
const labels = {
  "io.hitchlet.installation": "install",
  "io.hitchlet.runtime": "runtime",
  "io.hitchlet.allocation": "allocation",
  "io.hitchlet.generation": "1",
};
let containers: Record<string, any>;
const engine = () =>
  new LocalEngine({
    dockerHost: "unix:///run/docker.sock",
    nativeEngineId: "engine",
    ipv6SysctlRoot: "/synthetic-ipv6",
  });
beforeEach(() => {
  containers = Object.fromEntries(
    ["workload", "gateway"].map((name, n) => [
      name,
      {
        Id: name,
        Config: { Labels: labels },
        State: { Running: true },
        HostConfig: {
          NetworkMode: plan.networkName,
          Privileged: false,
          PortBindings: {},
          Sysctls: {
            "net.ipv6.conf.all.disable_ipv6": "1",
            "net.ipv6.conf.default.disable_ipv6": "1",
          },
        },
        NetworkSettings: {
          Ports: {},
          Networks: {
            [plan.networkName]: {
              NetworkID: plan.networkId,
              IPAddress: `172.30.77.${n + 2}`,
              IPAMConfig: { IPv4Address: `172.30.77.${n + 2}` },
            },
          },
        },
      },
    ]),
  );
  // Both initial info and frozen firewall readback use fixed Docker info argv.
  command.mockImplementation(async (bin: string, args: string[]) => {
    if (bin === "ip")
      return {
        stdout: JSON.stringify([
          {
            ifname: plan.bridgeInterface,
            linkinfo: {
              info_kind: "bridge",
              info_data: { nf_call_iptables: 1 },
            },
          },
        ]),
      };
    const [, , kind, , id] = args;
    if (kind === "info")
      return {
        stdout: JSON.stringify(
          args.at(-1) === "{{json .FirewallBackend}}"
            ? { Driver: "iptables", Info: [["EnableUserlandProxy", "false"]] }
            : {
                ID: "engine",
                SecurityOptions: ["name=seccomp"],
                FirewallBackend: {
                  Driver: "iptables",
                  Info: [["EnableUserlandProxy", "false"]],
                },
              },
        ),
      };
    if (kind === "network")
      return {
        stdout: JSON.stringify([
          {
            Id: plan.networkId,
            Name: plan.networkName,
            Driver: "bridge",
            Labels: labels,
            EnableIPv6: false,
            IPAM: {
              Config: [
                { Subnet: plan.networkSubnet, Gateway: plan.bridgeGateway },
              ],
            },
            Options: { "com.docker.network.bridge.name": plan.bridgeInterface },
          },
        ]),
      };
    if (kind === "container")
      return { stdout: JSON.stringify([containers[id!]]) };
    throw new Error("Unexpected synthetic command");
  });
});

it("binds each member link to actual running IP or its pre-start Engine reservation", async () => {
  await expect(engine().inspectAllocation(plan)).resolves.toMatchObject({
    bridge: plan.bridgeInterface,
  });
  for (const c of Object.values(containers)) {
    c.State.Running = false;
    c.NetworkSettings.Networks[plan.networkName].IPAddress = "";
  }
  await expect(engine().inspectAllocation(plan)).resolves.toMatchObject({
    containers: expect.any(Array),
  });
});

it("rejects changed IPs, foreign attachments and unknown ownership", async () => {
  const original = structuredClone(containers);
  for (const mutate of [
    () => {
      containers.gateway.NetworkSettings.Networks[plan.networkName].IPAddress =
        "172.30.77.4";
    },
    () => {
      containers.gateway.NetworkSettings.Networks.other = {
        NetworkID: "foreign",
      };
    },
    () => {
      containers.gateway.Config.Labels = {
        ...labels,
        "io.hitchlet.allocation": "other",
      };
    },
    () => {
      containers.gateway.HostConfig.Privileged = true;
    },
  ]) {
    containers = structuredClone(original);
    mutate();
    await expect(engine().inspectAllocation(plan)).rejects.toThrow();
  }
  const outside = {
    ...plan,
    memberLinks: [{ ...plan.memberLinks![0]!, fromIpv4: "172.30.78.3" }],
  };
  containers = structuredClone(original);
  containers.gateway.NetworkSettings.Networks[plan.networkName].IPAddress =
    "172.30.78.3";
  await expect(engine().inspectAllocation(outside)).rejects.toThrow(
    /address differs/,
  );
});

// The revoke exception is for pre-start cleanup only. This fixture has no real
// Docker daemon, sysfs writes or packet-filter operations.
describe("unstarted allocation cleanup", () => {
  const single = { ...plan, containerIds: ["workload"] };
  delete single.memberLinks;
  const cold = {
    enforceIPv6: true,
    enforceBridgeNetfilter: true,
    prestartRevoke: true,
  };
  let endpoints: unknown;
  let listed: string;
  let listedNetwork: string;
  let code: string;
  beforeEach(() => {
    endpoints = {};
    listed = "workload";
    listedNetwork = plan.networkId;
    code = "ENOENT";
    const c = containers.workload;
    c.State = {
      Running: false,
      Status: "created",
      Pid: 0,
      StartedAt: "0001-01-01T00:00:00Z",
    };
    c.RestartCount = 0;
    c.NetworkSettings.SandboxID = "";
    c.HostConfig.RestartPolicy = { Name: "no" };
    c.NetworkSettings.Networks[plan.networkName] = {
      NetworkID: "",
      EndpointID: "",
      GlobalIPv6Address: "",
      IPAddress: "",
    };
    vi.mocked(access).mockImplementation(async (path) => {
      if (path === "/sys/module/br_netfilter")
        throw Object.assign(new Error(code), { code });
    });
    const inspect = command.getMockImplementation()!;
    command.mockImplementation(async (bin: string, args: string[]) => {
      if (args[2] === "ps") return { stdout: listed };
      if (args[2] === "network" && args[3] === "ls")
        return { stdout: listedNetwork };
      const result = await inspect(bin, args);
      if (args[2] !== "network") return result;
      const [n] = JSON.parse(result.stdout);
      return { stdout: JSON.stringify([{ ...n, Containers: endpoints }]) };
    });
  });
  afterEach(() => vi.mocked(access).mockReset());
  it.each(["ENOENT", "EACCES"])(
    "rejects an unverified module directory (%s)",
    async (code) => {
      vi.mocked(readdir).mockRejectedValueOnce(
        Object.assign(new Error(code), { code }),
      );
      await expect(engine().inspectAllocation(single, cold)).rejects.toThrow(
        "Cannot verify Linux br_netfilter module",
      );
    },
  );
  it("keeps ensure and inspect strict and verifies both local inventories for cleanup", async () => {
    await expect(
      engine().inspectAllocation(single, {
        enforceIPv6: true,
        enforceBridgeNetfilter: true,
      }),
    ).rejects.toThrow(/br_netfilter/);
    await expect(engine().inspectAllocation(single)).rejects.toThrow(
      /br_netfilter/,
    );
    await expect(
      engine().inspectAllocation(single, cold),
    ).resolves.toMatchObject({ bridge: plan.bridgeInterface });
    const empty = { ...single, containerIds: [] };
    await expect(engine().inspectAllocation(empty, cold)).rejects.toThrow();
    listed = "";
    await expect(
      engine().inspectAllocation(empty, cold),
    ).resolves.toMatchObject({ bridge: plan.bridgeInterface });
    listedNetwork = "another";
    await expect(engine().inspectAllocation(empty, cold)).rejects.toThrow();
  });
  it.each([
    "running",
    "exited",
    "started",
    "unknown",
    "endpoint",
    "missing SandboxID",
    "missing EndpointID",
    "missing IPAddress",
    "missing GlobalIPv6Address",
    "extra",
    "mismatch",
    "address",
    "port",
    "denied",
    "foreign",
  ])("rejects %s", async (fault) => {
    const c = containers.workload;
    switch (fault) {
      case "running":
        c.State.Running = true;
        break;
      case "exited":
        c.State.Status = "exited";
        break;
      case "started":
        c.State.StartedAt = "2024-01-01T00:00:00Z";
        break;
      case "unknown":
        delete c.State.StartedAt;
        break;
      case "missing SandboxID":
        delete c.NetworkSettings.SandboxID;
        break;
      case "missing EndpointID":
      case "missing IPAddress":
      case "missing GlobalIPv6Address":
        delete c.NetworkSettings.Networks[plan.networkName][fault.slice(8)];
        break;
      case "endpoint":
        endpoints = { other: {} };
        break;
      case "extra":
        listed += "\nextra";
        break;
      case "mismatch":
        c.Id = "other";
        break;
      case "address":
        c.NetworkSettings.Networks[plan.networkName].IPAddress = "172.30.77.2";
        break;
      case "port":
        c.HostConfig.PortBindings = {
          "22/tcp": [{ HostIp: "127.0.0.1", HostPort: "2222" }],
        };
        break;
      case "denied":
        code = "EACCES";
        break;
      case "foreign":
        c.Config.Labels = { ...labels, "io.hitchlet.generation": "2" };
        break;
    }
    await expect(engine().inspectAllocation(single, cold)).rejects.toThrow();
  });
});

it("checks UDP protocol and live address against the declared binding before cleanup", async () => {
  const binding = [{ HostIp: "192.0.2.2", HostPort: "30530" }];
  const workload = containers.workload;
  workload.HostConfig.PortBindings = { "53/udp": binding };
  workload.NetworkSettings.Ports = { "53/udp": binding };
  const udp = {
    ...plan,
    publishedPorts: [
      {
        containerId: "workload",
        protocol: "udp" as const,
        hostAddress: "192.0.2.2",
        hostPort: 30530,
        containerPort: 53,
      },
    ],
  };
  await expect(engine().inspectAllocation(udp)).resolves.toMatchObject({
    bridge: plan.bridgeInterface,
  });
  workload.NetworkSettings.Ports = {
    "53/udp": [{ HostIp: "192.0.2.3", HostPort: "30530" }],
  };
  await expect(engine().inspectAllocation(udp)).rejects.toThrow(
    /Published port bindings/,
  );
  workload.NetworkSettings.Ports = { "53/udp": binding };
  workload.HostConfig.PortBindings = { "53/tcp": binding };
  await expect(engine().inspectAllocation(udp)).rejects.toThrow(
    /Published port bindings/,
  );
});
