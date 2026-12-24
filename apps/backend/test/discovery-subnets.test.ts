import { expect, it } from "vitest";
import {
  controllerNics,
  discoverySubnet,
  normalizeSubnets,
  scanScope,
} from "../src/bootstrap/discovery-subnets.js";
it("reads the actual Docker prefix and follows a replacement interface in automatic mode", () => {
  const base = {
    family: "IPv4" as const,
    internal: false,
    address: "172.30.0.2",
    netmask: "255.255.0.0",
    mac: "00:00:00:00:00:00",
    cidr: "172.30.0.2/16",
  };
  const docker = controllerNics({
    eth0: [base],
    lo: [{ ...base, internal: true }],
    other: [{ ...base, cidr: null }],
  });
  expect(docker).toEqual([
    { name: "eth0", address: "172.30.0.2", cidr: "172.30.0.0/16" },
  ]);
  const settings = { siteId: "local", subnets: null };
  expect(
    scanScope(
      settings,
      docker.map((i) => i.cidr),
      ["192.0.2.0/24"],
    ).effectiveSubnets,
  ).toEqual(["172.30.0.0/16"]);
  expect(scanScope(settings, ["10.0.0.0/23"], []).effectiveSubnets).toEqual([
    "10.0.0.0/23",
  ]);
  expect(
    scanScope({ ...settings, siteId: "remote" }, [], ["192.0.2.0/24"])
      .effectiveSubnets,
  ).toEqual(["192.0.2.0/24"]);
});
it("distinguishes a relay from a routed subnet and never expands a /16 to per-host traffic", () => {
  const subnets = normalizeSubnets([
    "192.0.2.17/24",
    "192.0.2.0/24",
    "198.51.100.196/25",
  ]);
  expect(subnets).toEqual(["192.0.2.0/24", "198.51.100.128/25"]);
  expect(
    scanScope(
      { siteId: "local", subnets },
      ["172.30.0.0/16"],
      ["192.0.2.0/24"],
    ),
  ).toMatchObject({
    detectedSubnets: ["172.30.0.0/16"],
    effectiveSubnets: subnets,
    routedSubnets: ["198.51.100.128/25"],
  });
  const subnet = discoverySubnet("198.51.100.196/30");
  expect(subnet.broadcast).toBe("198.51.100.199");
  expect(subnet.probeAddresses()).toEqual(["198.51.100.197", "198.51.100.198"]);
  expect(
    [
      "198.51.100.195",
      "198.51.100.196",
      "198.51.100.197",
      "198.51.100.199",
      "198.51.100.200",
    ].filter(subnet.contains),
  ).toEqual(["198.51.100.197"]);
  expect(discoverySubnet("192.0.2.0/24").probeAddresses()).toHaveLength(254);
  expect(discoverySubnet("172.30.0.0/16").probeAddresses()).toEqual([]);
});
