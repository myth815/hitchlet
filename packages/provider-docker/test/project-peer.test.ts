import { setTimeout as delay } from "node:timers/promises";
import { describe, it, expect, vi } from "vitest";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import {
  checkPeer,
  deviceServiceStatus,
  preparePeer,
  removePeer,
  type PeerIO,
} from "../src/project-peer.js";

const cid = "a".repeat(64),
  id = "b".repeat(64),
  execId = "c".repeat(64);
const key = "temporary-key-never-in-argv";
const plan = {
  identity: {
    installationId: "i",
    runtimeIdentityId: "r",
    allocationId: "alloc",
    generation: 5,
  },
} as ProvisionPlan;
function engine() {
  const endpoint = {
    launcher: new Uint8Array(),
    image: "netbirdio/netbird@sha256:" + "f".repeat(64),
    hostname: "workload1",
    origin: "http://172.29.55.1:18080",
    enroll: vi.fn(async () => key),
    confirm: vi.fn(async () => {}),
  };
  const active = vi.fn(async () => {});
  let present = false,
    cmd: string[] = [];
  const commands: string[][] = [];
  const state = { Running: false, Status: "created" };
  const peer = {
    Id: id,
    Name: "/hitchlet-peer-" + cid,
    Config: { Labels: {} as Record<string, string>, Image: "" },
    HostConfig: { NetworkMode: "" },
    State: state,
    ResolvConfPath: "/shared",
  };
  const status = {
    management: { connected: true, url: endpoint.origin },
    signal: { connected: true },
    netbirdIp: "100.81.2.3/16",
    fqdn: "peer.test",
    publicKey: "pub",
  };
  const data = {
    resolver: "nameserver 100.81.2.3\n",
    ip: "inet 100.81.2.3/16",
    fail: "",
    retain: false,
  };
  const receive = vi.fn((value: Buffer) => {
    expect(value.toString()).toBe(key + "\n");
    if (data.fail === "stdin") throw new Error(key);
  });
  const request = vi.fn(
    async (
      method: string,
      path: string,
      body?: unknown,
    ): Promise<Record<string, unknown>> => {
      if (path === "containers/hitchlet-peer-" + cid + "/json")
        return present ? peer : {};
      if (path === "containers/" + cid + "/json")
        return { Id: cid, State: { Running: true }, ResolvConfPath: "/shared" };
      if (path === "containers/create?name=hitchlet-peer-" + cid) {
        const config = body as typeof peer.Config & {
          HostConfig: typeof peer.HostConfig;
        };
        peer.Config = config;
        peer.HostConfig = config.HostConfig;
        present = true;
        return { Id: id };
      }
      if (path === "containers/" + id + "/start") {
        state.Running = true;
        state.Status = "running";
        return {};
      }
      if (method === "DELETE" && path === "containers/" + id + "?force=1&v=1") {
        present = data.retain;
        return {};
      }
      if (path === "containers/" + id + "/exec") {
        cmd = (body as { Cmd: string[] }).Cmd;
        commands.push(cmd);
        expect(body).toMatchObject({
          AttachStdout: true,
          AttachStderr: true,
          ...(cmd[3] === "enroll"
            ? { Tty: false, AttachStdin: true }
            : { Tty: true }),
        });
        return { Id: execId };
      }
      if (path === "exec/" + execId + "/json")
        return {
          Running: false,
          ExitCode:
            data.fail === cmd[0] || (data.fail === "up" && cmd[3] === "enroll")
              ? 1
              : 0,
        };
      throw new Error("Unexpected Docker path " + path);
    },
  );
  const io: PeerIO = {
    request,
    async startExec(e, stdin) {
      if (stdin) receive(stdin);
      expect(e).toBe(execId);
      if (cmd[1] === "status") return JSON.stringify(status) + "\r\n";
      if (cmd[0] === "ip") return data.ip;
      if (cmd[0] === "cat") return data.resolver;
      return "";
    },
  };
  return {
    io,
    endpoint,
    active,
    request,
    peer,
    status,
    receive,
    commands,
    data,
    prepare: () => preparePeer(io, plan, cid, endpoint, active),
  };
}
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => {}) }));

describe("Docker project peer", () => {
  it("requires the combined TLS service advertised by NetBird and ignores STUN hints", () => {
    const origin = new URL("https://netbird.example.test");
    const status = (uri: string, signal = origin.origin) =>
      deviceServiceStatus(
        {
          signal: { url: signal },
          relays: {
            details: [{ uri: "stun:netbird.example.test:3478" }, { uri }],
          },
        },
        origin,
      );
    const same = "rels://netbird.example.test:443";
    expect(status(same)).toBe(true);
    expect(status("rels://other.example.test:443")).toBe(false);
    expect(status("rel://netbird.example.test:443")).toBe(false);
    expect(status("rels://netbird.example.test:8443")).toBe(false);
    expect(status(same, "https://other.example.test")).toBe(false);
    expect(status("stun:netbird.example.test:3478")).toBe(false);
    expect(status("not a URL")).toBe(false);
  });

  it("rejects a non-isolated listener before writing Docker state", async () => {
    const e = engine();
    const bind = vi.fn(async () => {});
    await expect(
      preparePeer(
        e.io,
        plan,
        cid,
        {
          ...e.endpoint,
          origin: "https://127.0.0.1",
          deviceService: { origin: "https://netbird.example.test", bind },
        },
        e.active,
      ),
    ).rejects.toThrow("Invalid project device service");
    expect(e.request).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });
  it("uses a dedicated sidecar and one-line stdin key, rechecks readiness on reentry without another enrollment", async () => {
    const e = engine();
    await e.prepare();
    expect(e.peer.Config).toMatchObject({
      Image: e.endpoint.image,
      Entrypoint: ["netbird"],
      HostConfig: {
        NetworkMode: "container:" + cid,
        CgroupnsMode: "host",
        CapAdd: ["NET_ADMIN"],
        LogConfig: { Type: "none" },
        RestartPolicy: { Name: "no" },
        Devices: [{ PathOnHost: "/dev/net/tun" }],
      },
    });
    expect(e.peer.Config.Labels["io.hitchlet.allocation"]).toBeUndefined();
    expect(e.commands[0]?.slice(-4)).toEqual([
      id,
      "172.29.55.1",
      "18080",
      "install",
    ]);
    expect(e.commands[0]?.[2]).toContain("127.0.0.11/32");
    expect(e.commands[1]).toContain("--disable-client-routes");
    expect(e.commands[1]).toContain("--disable-server-routes");
    expect(e.commands[1]?.[2]).toContain(
      'netbird up "$@" --setup-key-file /dev/stdin',
    );
    expect(e.receive.mock.calls[0]?.[0].every((x) => x === 0)).toBe(true);
    expect(JSON.stringify(e.request.mock.calls)).not.toContain(key);
    expect(e.endpoint.enroll).toHaveBeenCalledWith(cid, "alloc", 5);
    expect(e.endpoint.confirm).toHaveBeenCalledWith({
      peerContainerId: id,
      address: "100.81.2.3",
      fqdn: "peer.test",
      publicKey: "pub",
    });
    await e.prepare();
    expect(e.endpoint.enroll).toHaveBeenCalledTimes(1);
    expect(e.endpoint.confirm).toHaveBeenCalledTimes(2);
    await checkPeer(e.io, plan, cid);
    e.peer.State.Running = false;
    await expect(checkPeer(e.io, plan, cid)).rejects.toThrow("unavailable");
    await removePeer(e.io, plan, cid);
    await removePeer(e.io, plan, cid);
    expect(
      e.request.mock.calls.filter(([method]) => method === "DELETE"),
    ).toHaveLength(1);
  });
  it.each([
    "workload",
    "generation",
    "allocation",
    "runtime",
    "installation",
    "namespace",
  ])("refuses to touch peer with changed %s", async (field) => {
    const e = engine();
    await e.prepare();
    if (field === "namespace") e.peer.HostConfig.NetworkMode = "bridge";
    else e.peer.Config.Labels["io.hitchlet.project-peer." + field] = "other";
    await expect(removePeer(e.io, plan, cid)).rejects.toThrow("ownership");
    await expect(checkPeer(e.io, plan, cid)).rejects.toThrow("ownership");
    expect(e.request.mock.calls.some(([method]) => method === "DELETE")).toBe(
      false,
    );
  });
  it("requires actual absence after DELETE", async () => {
    const e = engine();
    await e.prepare();
    e.data.retain = true;
    await expect(removePeer(e.io, plan, cid)).rejects.toThrow("still present");
  });
  it.each(["up", "stdin", "enroll"])(
    "redacts failed %s and clears the stdin buffer",
    async (fail) => {
      const e = engine();
      e.data.fail = fail;
      if (fail === "enroll")
        e.endpoint.enroll.mockRejectedValue(new Error(key));
      await expect(e.prepare()).rejects.toThrow(
        /^Project peer enrollment failed$/,
      );
      if (fail !== "enroll")
        expect(e.receive.mock.calls[0]?.[0].every((x) => x === 0)).toBe(true);
      expect(e.endpoint.confirm).not.toHaveBeenCalled();
    },
  );
  it("does not enroll on a failed guard or a resolver path mismatch", async () => {
    for (const fail of ["sh", "resolver"]) {
      const e = engine();
      e.data.fail = fail;
      if (fail === "resolver") e.peer.ResolvConfPath = "/other";
      await expect(e.prepare()).rejects.toThrow();
      expect(e.endpoint.enroll).not.toHaveBeenCalled();
    }
  });
  it("rejects mutable tags and non-IP origins before creating", async () => {
    const e = engine();
    e.endpoint.origin = "https://example.invalid";
    await expect(e.prepare()).rejects.toThrow("configuration");
    e.endpoint.origin = "https://172.29.55.1";
    e.endpoint.image = "netbirdio/netbird:latest";
    await expect(e.prepare()).rejects.toThrow("configuration");
    expect(e.request).not.toHaveBeenCalled();
  });
  it("rechecks cancellation before transferring the credential", async () => {
    const e = engine();
    e.endpoint.enroll.mockImplementation(async () => {
      e.active.mockRejectedValue(new Error("cancel"));
      return key;
    });
    await expect(e.prepare()).rejects.toThrow("enrollment failed");
    expect(e.receive).not.toHaveBeenCalled();
    expect(e.endpoint.confirm).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "allows native reconnect only on the pinned replacement origin (matching=%s)",
    async (matching) => {
      const e = engine();
      await e.prepare();
      e.endpoint.enroll.mockClear();
      e.endpoint.confirm.mockClear();
      vi.mocked(delay).mockClear();
      const wireId = "d".repeat(64);
      const isolated = { remoteIpv4: "192.168.5.1", port: 51944 };
      Object.assign(e.peer.State, { Running: false, Status: "created" });
      Object.assign(e.peer.HostConfig, {
        NetworkMode: "bridge",
        Privileged: false,
        CapDrop: ["ALL"],
        CapAdd: ["NET_ADMIN", "NET_RAW"],
      });
      e.peer.Config.Labels["io.hitchlet.project.mode"] = "isolated-v1";
      e.peer.ResolvConfPath = "/private";
      const io: PeerIO = {
        ...e.io,
        request: async (method, path, body) => {
          if (path === "containers/" + id + "/json") return e.peer;
          if (path === "containers/hitchlet-wire-" + cid + "/json")
            return {
              Id: wireId,
              Name: "/hitchlet-wire-" + cid,
              Config: { Labels: e.peer.Config.Labels },
              HostConfig: {
                NetworkMode: "container:" + cid,
                PidMode: "container:" + id,
              },
            };
          return e.request(method, path, body);
        },
      };
      Object.assign(e.status, { daemonStatus: "Connecting" });
      e.status.management.connected = false;
      if (!matching) e.status.management.url = "http://192.168.5.9";
      const signal = new AbortController().signal;
      const observing = {
        ...plan,
        observationClaim: { signal, renew: async () => 100 },
      } satisfies ProvisionPlan;
      await expect(
        preparePeer(io, observing, cid, { ...e.endpoint, isolated }, e.active, {
          peerId: id,
          wireId,
          replacement: "same-claim",
        }),
      ).rejects.toThrow("readiness timeout");
      expect(delay).toHaveBeenCalledTimes(40);
      expect(delay).toHaveBeenNthCalledWith(10, 250, undefined, { signal });
      expect(delay).toHaveBeenNthCalledWith(
        11,
        matching ? 1000 : 250,
        undefined,
        { signal },
      );
      expect(e.endpoint.enroll).not.toHaveBeenCalled();
      expect(e.endpoint.confirm).not.toHaveBeenCalled();
    },
  );
  it.each(["signal", "management", "wt0", "dns"])(
    "does not confirm an endpoint with invalid %s",
    async (fault) => {
      const e = engine();
      if (fault === "signal" || fault === "management")
        e.status[fault].connected = false;
      if (fault === "wt0") e.data.ip = "inet 100.81.2.4/16";
      if (fault === "dns") e.data.resolver += "nameserver 127.0.0.11\n";
      const done = expect(e.prepare()).rejects.toThrow("readiness timeout");
      await done;
      expect(e.endpoint.confirm).not.toHaveBeenCalled();
    },
  );
});
