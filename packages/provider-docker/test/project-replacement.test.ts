import { it, expect, vi } from "vitest";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import { replacePeer, inspectWire, type PeerIO } from "../src/project-peer.js";

const workloadId = "a".repeat(64),
  peerId = "b".repeat(64),
  wireId = "c".repeat(64);
const state = "11111111-1111-4111-8111-111111111111",
  volume = "hitchlet-state-" + workloadId;
const labels = {
  "io.hitchlet.project-peer.workload": workloadId,
  "io.hitchlet.project-peer.installation": "i",
  "io.hitchlet.project-peer.runtime": "r",
  "io.hitchlet.project-peer.allocation": "a",
  "io.hitchlet.project-peer.generation": "1",
  "io.hitchlet.project.mode": "isolated-v1",
  "io.hitchlet.project.state": state,
};
function fixture() {
  const replaceProject = vi.fn(async () => {});
  const plan = {
    identity: {
      installationId: "i",
      runtimeIdentityId: "r",
      allocationId: "a",
      generation: 1,
    },
    executionPhase: "observe",
    observationClaim: {
      renew: async () => 100,
      signal: new AbortController().signal,
      replaceProject,
    },
  } as unknown as ProvisionPlan;
  const endpoint = {
    hostname: "h",
    origin: "http://172.29.55.1",
    launcher: new Uint8Array(),
    image: "netbirdio/netbird@sha256:" + "f".repeat(64),
    isolated: { port: 51945, remoteIpv4: "192.168.5.1" },
    assertResume: vi.fn(async () => {}),
    enroll: vi.fn(async () => "unused"),
    confirm: vi.fn(async () => {}),
  };
  const wire = {
    Id: wireId,
    Name: "/hitchlet-wire-" + workloadId,
    Config: { Labels: { ...labels } },
    HostConfig: {
      NetworkMode: "container:" + workloadId,
      PidMode: "container:" + peerId,
    },
    State: { Status: "exited" },
  };
  const v = {
    Name: volume,
    CreatedAt: "2026-01-01T00:00:00Z",
    Driver: "local",
    Scope: "local",
    Options: {},
    Labels: { ...labels },
  };
  const objects: Record<string, unknown> = {
    ["containers/" + workloadId + "/json"]: {
      Id: workloadId,
      Config: { Labels: labels },
      State: { Running: true },
    },
    ["containers/" + wireId + "/json"]: wire,
    ["containers" + wire.Name + "/json"]: wire,
    ["volumes/" + volume]: v,
  };
  const request = vi.fn(async (method: string, path: string) => {
    if (method !== "GET") throw Error("unexpected mutation");
    return (objects[path] ?? {}) as Record<string, unknown>;
  });
  const rows: unknown[] = [];
  const io: PeerIO = {
    request,
    inventory: async () => rows,
    startExec: async () => {
      throw Error("unexpected exec");
    },
  };
  return {
    io,
    endpoint,
    plan,
    replaceProject,
    v,
    wire,
    rows,
    objects,
    request,
  };
}
it.each([
  "relabel",
  "second mount",
  "changed driver",
  "renamed peer",
  "missing",
  "running helper",
])(
  "rejects %s before removing a helper or reserving an intent",
  async (fault) => {
    const {
      io,
      endpoint,
      plan,
      replaceProject,
      v,
      wire,
      rows,
      objects,
      request,
    } = fixture();
    switch (fault) {
      case "relabel":
        v.Labels["io.hitchlet.project.state"] = "other";
        break;
      case "second mount":
        rows.push({ Id: "foreign", Mounts: [{ Name: volume }] });
        break;
      case "changed driver":
        v.Driver = "other";
        break;
      case "renamed peer":
        objects["containers/" + peerId + "/json"] = { Id: peerId };
        break;
      case "missing":
        delete objects["volumes/" + volume];
        break;
      case "running helper":
        wire.State.Status = "running";
        break;
    }
    await expect(
      replacePeer(io, plan, endpoint, { workloadId, peerId, wireId }, state),
    ).rejects.toThrow();
    expect(request.mock.calls.every(([m]) => m === "GET")).toBe(true);
    expect(replaceProject).not.toHaveBeenCalled();
    expect(endpoint.enroll).not.toHaveBeenCalled();
  },
);
it("rejects a wire from another replacement even with matching owner and namespaces", async () => {
  const { io, plan, wire } = fixture();
  Object.assign(wire.Config.Labels, {
    "io.hitchlet.project.replacement": "other",
  });
  await expect(
    inspectWire(io, plan, workloadId, peerId, {
      state,
      replacement: "expected",
    }),
  ).rejects.toThrow(/ownership/);
});
