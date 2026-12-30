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
