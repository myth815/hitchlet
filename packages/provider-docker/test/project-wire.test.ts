import { expect, it, vi } from "vitest";
import { transportSpec, checkBinding } from "../src/project-wire.js";
import { inspectWire, type PeerIO } from "../src/project-peer.js";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
const origin = new URL("https://192.0.2.1");
const outbound = { remoteIpv4: "192.0.2.3", port: 51944 };
const inbound = { ...outbound, bindIpv4: "192.0.2.2" };
const cid = "a".repeat(64),
  peer = "b".repeat(64),
  wire = "c".repeat(64);
it("publishes only a configured peer address and keeps the helper unprivileged", () => {
  const a = transportSpec(outbound, origin),
    b = transportSpec(inbound, origin);
  expect(a.host.PortBindings).toBeUndefined();
  expect(b.host.PortBindings).toEqual({
    "51944/udp": [{ HostIp: inbound.bindIpv4, HostPort: "51944" }],
  });
  expect(b.host.NetworkMode).toBe("bridge");
  expect(b.host.CapDrop).toEqual(["ALL"]);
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
    HostConfig: { ...host, CapAdd: ["NET_ADMIN"], Privileged: false },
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
