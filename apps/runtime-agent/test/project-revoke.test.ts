import { describe, it, expect } from "vitest";
import type { RuntimeNetworkPlan } from "@hitchlet/contracts/internal";
import {
  assertProjectAbsent,
  assertProjectMode,
  revokeProject,
} from "../src/project-revoke.js";

const cid = "a".repeat(64),
  peer = "b".repeat(64),
  helper = "c".repeat(64);
const plan = {
  containerIds: [cid],
  isolatedProject: true,
  installationId: "inst",
  runtimeIdentityId: "runtime",
  allocationId: "alloc",
  generation: 2,
} as unknown as RuntimeNetworkPlan;
function fixture() {
  const rows = [peer, helper].map((id) => ({
    id,
    name: (id === peer ? "hitchlet-peer-" : "hitchlet-wire-") + cid,
    workload: cid,
    allocation: "alloc",
    generation: "2",
  }));
  const claims = rows.map((r) => ({
    id: r.id,
    name: "/" + r.name,
    labels: {
      "io.hitchlet.project.mode": "isolated-v1",
      "io.hitchlet.project-peer.installation": "inst",
      "io.hitchlet.project-peer.runtime": "runtime",
      "io.hitchlet.project-peer.workload": cid,
      "io.hitchlet.project-peer.allocation": "alloc",
      "io.hitchlet.project-peer.generation": "2",
    },
    entry: ["sleep", "30"],
    image: "netbirdio/netbird@sha256:" + "d".repeat(64),
    cmd: null,
    mounts: [],
    host: {
      SecurityOpt: ["no-new-privileges"],
      Privileged: false,
      RestartPolicy: { Name: "no" },
      NetworkMode: r.id === peer ? "bridge" : "container:" + cid,
      PidMode: r.id === peer ? "" : "container:" + peer,
      CapAdd: ["NET_ADMIN"],
      CapDrop: ["ALL"],
    },
  }));
  const removed: string[] = [];
  const docker = async (args: readonly string[]) => {
    const id = args.at(-1)!;
    if (args[1] === "ls")
      return rows
        .filter((r) => !removed.includes(r.id))
        .map((r) => JSON.stringify(r))
        .join("\n");
    if (args[1] === "inspect")
      return JSON.stringify(claims.find((c) => c.id === id));
    expect(args).toEqual(["container", "rm", "--force", "--volumes", id]);
    removed.push(id);
    return id;
  };
  return { rows, claims, docker, removed };
}
describe("isolated peer inventory", () => {
  it("targets the workload in a gateway-first group and refuses to use the gateway as a peer owner", async () => {
    const gateway = "d".repeat(64),
      f = fixture();
    const group = {
      ...plan,
      isolatedWorkloadId: cid,
      containerIds: [gateway, cid],
    };
    await expect(revokeProject(f.docker, group, gateway)).rejects.toThrow(
      /workload identity/,
    );
    expect(f.removed).toEqual([]);
    await revokeProject(f.docker, group, cid);
    expect(f.removed).toEqual([helper, peer]);
  });
  it("validates before deleting helper then peer and tolerates replay", async () => {
    const f = fixture();
    await revokeProject(f.docker, plan, cid);
    await revokeProject(f.docker, plan, cid);
    expect(f.removed).toEqual([helper, peer]);
  });
  it("uses a verified CID on empty revoke and persists peer before deleting", async () => {
    const f = fixture();
    const observed: string[] = [];
    await revokeProject(
      f.docker,
      { ...plan, containerIds: [] },
      cid,
      undefined,
      async (id) => {
        expect(f.removed).toEqual([]);
        observed.push(id);
      },
    );
    expect(observed).toEqual([peer]);
    expect(f.removed).toEqual([helper, peer]);
  });
  it("removes a lone helper only with the original PID namespace owner and fixed launcher", async () => {
    const f = fixture();
    f.rows.shift();
    const empty = { ...plan, containerIds: [] };
    await expect(revokeProject(f.docker, empty, cid)).rejects.toThrow();
    await expect(
      revokeProject(f.docker, empty, cid, "e".repeat(64)),
    ).rejects.toThrow();
    f.claims[1]!.entry = ["sleep", "31"];
    await expect(revokeProject(f.docker, empty, cid, peer)).rejects.toThrow();
    expect(f.removed).toEqual([]);
    f.claims[1]!.entry = ["sleep", "30"];
    await revokeProject(f.docker, empty, cid, peer);
    expect(f.removed).toEqual([helper]);
  });
  it("rejects peer replacement and a persistence failure before deletion", async () => {
    const f = fixture();
    await expect(
      revokeProject(f.docker, plan, cid, "e".repeat(64)),
    ).rejects.toThrow();
    await expect(
      revokeProject(f.docker, plan, cid, undefined, async () => {
        throw Error("journal unavailable");
      }),
    ).rejects.toThrow("journal unavailable");
    expect(f.removed).toEqual([]);
  });
  it("refuses downgrade on bridge or workload", () => {
    expect(() => assertProjectMode(plan, {})).toThrow();
    expect(() =>
      assertProjectMode(
        { ...plan, isolatedProject: undefined } as RuntimeNetworkPlan,
        { "io.hitchlet.project.mode": "isolated-v1" },
      ),
    ).toThrow();
  });
  it.each([
    "mode",
    "name",
    "id",
    "pid",
    "restart",
    "generation",
    "network",
    "cap",
    "unexpected",
  ])("never deletes on %s mismatch", async (kind) => {
    const f = fixture(),
      p = f.claims[0]!,
      h = f.claims[1]!;
    if (kind === "mode") p.labels["io.hitchlet.project.mode"] = "shared";
    if (kind === "name") p.name = "/elsewhere";
    if (kind === "id") h.id = "z";
    if (kind === "pid") h.host.PidMode = "host";
    if (kind === "restart") p.host.RestartPolicy.Name = "always";
    if (kind === "generation")
      p.labels["io.hitchlet.project-peer.generation"] = "3";
    if (kind === "network") p.host.NetworkMode = "container:" + cid;
    if (kind === "cap") h.host.CapAdd.push("SYS_ADMIN");
    if (kind === "unexpected")
      f.rows.push({ ...f.rows[0]!, id: "d".repeat(64), name: "renamed" });
    await expect(revokeProject(f.docker, plan, cid)).rejects.toThrow();
    expect(f.removed).toEqual([]);
  });
  it("checks ID and name replacement in readback and allocation when CID is lost", async () => {
    const f = fixture();
    await expect(assertProjectAbsent(f.docker, plan)).rejects.toThrow(
      "remains",
    );
    for (const stale of [
      { id: peer, name: "renamed" },
      { id: "e".repeat(64), name: "hitchlet-wire-" + cid },
    ]) {
      await expect(
        assertProjectAbsent(
          async () =>
            JSON.stringify({
              ...stale,
              allocation: "",
              generation: "",
              workload: "",
            }),
          plan,
          cid,
          [peer],
        ),
      ).rejects.toThrow("remains");
    }
  });
});

it("uses the verified bridge after workload loss and never deletes during remove", async () => {
  const { LocalEngine } = await import("../src/engine.js");
  const engine = new LocalEngine({
    dockerHost: "unix:///unused",
    nativeEngineId: "engine",
    ipv6SysctlRoot: "/unused",
  });
  const f = fixture();
  const empty = {
    ...plan,
    containerIds: [],
    networkId: "net",
    networkName: "hitchlet-work",
    nativeEngineId: "engine",
  };
  const bridge = {
    Id: "net",
    Name: empty.networkName,
    Driver: "bridge",
    Labels: {
      "io.hitchlet.installation": "inst",
      "io.hitchlet.runtime": "runtime",
      "io.hitchlet.allocation": "alloc",
      "io.hitchlet.generation": "2",
      "io.hitchlet.project.mode": "isolated-v1",
    },
  };
  Object.assign(engine, {
    docker: async (args: readonly string[]) => {
      if (args[0] === "info") return JSON.stringify({ ID: "engine" });
      if (args[0] === "network") return JSON.stringify([bridge]);
      return f.docker(args);
    },
  });
  const remember = async (id: string) => {
    expect(id).toBe(peer);
  };
  await expect(
    engine.assertIsolatedProjectAbsent(empty, cid, peer),
  ).rejects.toThrow("remains");
  await expect(
    engine.revokeIsolatedProject(empty, undefined, peer, remember),
  ).rejects.toThrow("remains");
  bridge.Labels["io.hitchlet.generation"] = "3";
  await expect(
    engine.revokeIsolatedProject(empty, cid, peer, remember),
  ).rejects.toThrow("ownership");
  bridge.Labels["io.hitchlet.generation"] = "2";
  await expect(
    engine.revokeIsolatedProject(
      { ...empty, nativeEngineId: "other" },
      cid,
      peer,
      remember,
    ),
  ).rejects.toThrow("Engine");
  expect(f.removed).toEqual([]);
  await engine.revokeIsolatedProject(empty, cid, peer, remember);
  expect(f.removed).toEqual([helper, peer]);
  await engine.assertIsolatedProjectAbsent(empty, cid, peer);
});

describe("project state volume", () => {
  const stateId = "a90c878e-fc23-4694-9d1d-81e9bc84be1d";
  const replacementId = "684a2fab-0c8d-4148-b85e-ad1138e4fa30";
  const current = { ...plan, isolatedStateId: stateId };
  const next = { ...current, isolatedReplacementId: replacementId };
  const name = "hitchlet-state-" + cid;
  const stateLabel = "io.hitchlet.project.state";

  function stateFixture(replaced = false) {
    const f = fixture();
    const labels = { ...f.claims[0]!.labels, [stateLabel]: stateId };
    for (const claim of f.claims)
      Object.assign(
        claim.labels,
        labels,
        replaced ? { "io.hitchlet.project.replacement": replacementId } : {},
      );
    const mount = {
      Type: "volume",
      Name: name,
      Destination: "/var/lib/netbird",
      RW: true,
    };
    Object.assign(f.claims[0]!, { mounts: [mount] });
    const volume = {
      Name: name,
      Driver: "local",
      Scope: "local",
      Options: null,
      Labels: labels,
    };
    const state = { present: true, busy: false, lostAck: false, keep: false };
    const docker = async (args: readonly string[]) => {
      if (args[0] !== "volume") return f.docker(args);
      if (args[1] === "ls") return state.present ? JSON.stringify(name) : "";
      expect(args.at(-1)).toBe(name);
      if (args[1] === "inspect") return JSON.stringify(volume);
      expect(args).toEqual(["volume", "rm", name]);
      if (state.busy) throw Error("volume in use");
      f.removed.push(name);
      state.present = state.keep;
      if (state.lostAck) throw Error("lost ACK");
      return name;
    };
    return { ...f, volume, state, docker, mount };
  }

  it("binds a replacement before removing helper, peer, then the original volume", async () => {
    const f = stateFixture(true);
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow();
    await expect(
      revokeProject(f.docker, next, cid, "e".repeat(64)),
    ).rejects.toThrow();
    expect(f.removed).toEqual([]);
    await revokeProject(f.docker, next, cid, peer);
    await revokeProject(f.docker, { ...next, containerIds: [] }, cid, peer);
    expect(f.removed).toEqual([helper, peer, name]);
  });
  it("cleans the original helper after external deletion and tolerates absent state", async () => {
    const f = stateFixture();
    f.rows.shift();
    f.state.present = false;
    await revokeProject(f.docker, current, cid, peer);
    expect(f.removed).toEqual([helper]);
  });
  it("requires exact state and peer mount before deleting containers", async () => {
    const f = stateFixture();
    f.mount.Name = "other";
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow();
    await expect(revokeProject(f.docker, plan, cid)).rejects.toThrow();
    expect(f.removed).toEqual([]);
  });
  it.each([
    { Driver: "remote" },
    { Scope: "global" },
    { Options: { device: "other" } },
    { Name: "other" },
    {
      Labels: {
        "io.hitchlet.project.mode": "isolated-v1",
        [stateLabel]: stateId,
      },
    },
  ])("never deletes a foreign volume %o", async (change) => {
    const f = stateFixture();
    f.rows.length = 0;
    Object.assign(f.volume, change);
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow();
    expect(f.removed).toEqual([]);
  });
  it("does not accept a changed UUID, a busy mount or unconfirmed deletion", async () => {
    const f = stateFixture();
    f.rows.length = 0;
    f.volume.Labels[stateLabel] = replacementId;
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow();
    f.volume.Labels[stateLabel] = stateId;
    f.state.busy = true;
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow(
      "in use",
    );
    expect(f.removed).toEqual([]);
    f.state.busy = false;
    f.state.keep = true;
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow(
      "volume remains",
    );
    await expect(assertProjectAbsent(f.docker, current)).rejects.toThrow(
      "volume remains",
    );
  });
  it("recovers after a lost delete ACK and detects a volume reappearing on remove", async () => {
    const f = stateFixture();
    f.state.lostAck = true;
    await expect(revokeProject(f.docker, current, cid)).rejects.toThrow(
      "lost ACK",
    );
    await revokeProject(f.docker, current, cid, peer);
    expect(f.removed).toEqual([helper, peer, name]);
    f.state.present = true;
    await expect(assertProjectAbsent(f.docker, current, cid)).rejects.toThrow(
      "volume remains",
    );
  });
});
