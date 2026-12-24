import { afterEach, expect, it, vi } from "vitest";
import type { AllocationPowerTarget } from "@hitchlet/sqlite/execution";
import { containerOwnership } from "@hitchlet/provider-docker/provider";
import type { DockerEngineTransport } from "@hitchlet/provider-docker";
import { AllocationPower } from "../src/bootstrap/allocation-power.js";

function target(id: string, parent: string | null): AllocationPowerTarget {
  return {
    identity: {
      allocationId: id,
      installationId: "controller",
      runtimeIdentityId: "runtime-" + id,
      connectionRevisionId: "original-" + id,
      generation: 1,
      controlVersion: 1,
      operationId: "provision-" + id,
      purpose: "tenant",
    },
    nativeIds: [id.repeat(64)],
    engineId: "engine-" + id,
    contractHash: "hash",
    machineId: "host",
    revisionId: "original-" + id,
    controllerEpoch: 1,
    provider: "docker",
    config: "{}",
    observed: "stopped",
    affected: 1,
    protection: null,
    parent,
  };
}

// Exercise the parent/child orchestration with two independently addressable
// native transports. VM driver tests cover the parent protocol itself.
function setup() {
  const parent = target("a", null);
  const child = target("b", "a");
  const running = new Set<string>();
  const posts: string[] = [];
  const store = {
    target: vi.fn(async (id: string) =>
      structuredClone(id === "a" ? parent : child),
    ),
    revalidate: vi.fn(async () => {}),
    begin: vi.fn(async (t: AllocationPowerTarget) => t.identity.allocationId),
    finish: vi.fn(async () => {}),
    fail: vi.fn(),
    unresolved: vi.fn(),
  };
  const host = {
    canRestoreParent: vi.fn(async () => false),
    view: vi.fn(),
    request: vi.fn(),
  };
  let unavailable = true;
  let changed = "";
  const forRevision = vi.fn(
    async (revision: string): Promise<DockerEngineTransport> => {
      const t = revision === parent.revisionId ? parent : child;
      if (t === child && !running.has("a"))
        throw new Error("Parent is stopped");
      if (t === child && unavailable) {
        unavailable = false;
        child.revisionId = "new-route";
        throw new Error("Waiting for engine");
      }
      return {
        async send({ method, path }) {
          const id = t.identity.allocationId;
          if (path === "info")
            return Response.json({
              ID: changed === "engine" ? "other" : t.engineId,
            });
          if (method === "POST") {
            posts.push(path);
            running.add(id);
            return new Response(null, { status: 204 });
          }
          const labels = containerOwnership(t.identity, t.contractHash);
          if (changed === "allocation")
            labels["io.hitchlet.allocation"] = "other";
          return Response.json({
            Id: changed === "native" ? "c".repeat(64) : t.nativeIds[0],
            Config: { Labels: labels },
            State: { Running: running.has(id) },
          });
        },
      };
    },
  );
  const power = new AllocationPower(
    store,
    host,
    { forRevision },
    { forRevision: vi.fn() },
    undefined,
  );
  return {
    power,
    child,
    store,
    host,
    posts,
    forRevision,
    change: (what: string) => {
      changed = what;
    },
  };
}
afterEach(() => vi.restoreAllMocks());

it("wakes the original ancestor, waits for the child engine and uses its current route only once", async () => {
  const { power, host, child, posts, forRevision, store } = setup();
  expect(await power.view("b")).toMatchObject({ connected: false, wake: true });
  expect(await power.request("b", "wake")).toEqual({
    action: "wake",
    state: "accepted",
  });
  expect(host.request).not.toHaveBeenCalled();
  expect(posts).toEqual([
    "containers/" + "a".repeat(64) + "/start",
    "containers/" + "b".repeat(64) + "/start",
  ]);
  expect(forRevision).toHaveBeenLastCalledWith(
    "new-route",
    false,
    child.controllerEpoch,
  );
  expect(store.finish).toHaveBeenCalledTimes(2);
});

it("stops before dialing a replacement when the child was reassigned during parent startup", async () => {
  const { power, child, posts, store } = setup();
  store.finish.mockImplementationOnce(async () => {
    child.identity = { ...child.identity, generation: 2 };
  });
  await expect(power.request("b", "wake")).rejects.toMatchObject({
    code: "conflict",
  });
  expect(posts).toEqual(["containers/" + "a".repeat(64) + "/start"]);
});
it.each(["allocation", "engine", "native"])(
  "does not send a power command after a %s identity mismatch",
  async (what) => {
    const { power, posts, store, change } = setup();
    change(what);
    await expect(power.request("a", "wake")).rejects.toThrow();
    expect(posts).toEqual([]);
    expect(store.begin).not.toHaveBeenCalled();
  },
);
it("blocks interruption when an affected shared descendant is occupied", async () => {
  const { power, store, posts } = setup();
  store.target.mockResolvedValueOnce({
    ...target("a", null),
    protection: "occupied",
  });
  await expect(power.request("a", "forceShutdown")).rejects.toMatchObject({
    code: "conflict",
  });
  expect(posts).toEqual([]);
  expect(store.begin).not.toHaveBeenCalled();
});

it.each(["wake", "shutdown", "forceShutdown"] as const)(
  "recovers a partial Docker group with %s without repeating completed actions",
  async (action) => {
    const t = target("a", null);
    t.nativeIds = ["a".repeat(64), "b".repeat(64)];
    const ids = new Set(t.nativeIds);
    const posts: string[] = [];
    let lostReply = false;
    const transport: DockerEngineTransport = {
      async send({ method, path }) {
        if (lostReply) throw Error("engine unavailable");
        if (path === "info") return Response.json({ ID: t.engineId });
        const id = path.split("/")[1]!;
        if (method === "POST") {
          posts.push(path);
          if (posts.length === 2) {
            lostReply = action === "wake";
            throw Error("lost socket");
          }
          if (path.endsWith("/start")) ids.add(id);
          else ids.delete(id);
          return new Response(null, { status: 204 });
        }
        return Response.json({
          Id: id,
          Config: { Labels: containerOwnership(t.identity, t.contractHash) },
          State: { Running: ids.has(id) },
        });
      },
    };
    const store = {
      target: async () => t,
      revalidate: vi.fn(),
      begin: vi.fn(async () => "op"),
      finish: vi.fn(),
      fail: vi.fn(),
      unresolved: async () => [
        {
          id: "op",
          step_key: "shutdown",
          allocation_id: "a",
          deadline_ms: 0n,
          intent_json: JSON.stringify({
            identity: t.identity,
            nativeIds: t.nativeIds,
          }),
        },
      ],
    };
    const host = {
      canRestoreParent: async () => false,
      view: vi.fn(),
      request: vi.fn(),
    };
    const power = new AllocationPower(
      store,
      host,
      { forRevision: async () => transport },
      { forRevision: vi.fn() },
      undefined,
    );
    await expect(power.request("a", "shutdown")).rejects.toMatchObject({
      code: "management_result_unknown",
    });
    if (lostReply) {
      expect(store.finish).toHaveBeenLastCalledWith("op", null);
      lostReply = false;
      await power.recover();
    }
    expect(store.finish).toHaveBeenLastCalledWith("op", "partial");
    expect(store.fail).not.toHaveBeenCalled();
    expect(await power.view("a")).toMatchObject({
      policyStatus: "partial",
      shutdown: true,
      wake: true,
      forceShutdown: true,
      restart: false,
      forceRestart: false,
      restorePower: false,
    });
    await expect(power.request("a", "restart")).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(power.request("a", "restorePower")).rejects.toMatchObject({
      code: "execution_mode_unsupported",
    });
    expect(posts).toHaveLength(2);
    await expect(power.request("a", action)).resolves.toEqual({
      action,
      state: "accepted",
    });
    expect(posts.slice(2)).toEqual([
      "containers/" +
        (action === "wake"
          ? t.nativeIds[1] + "/start"
          : t.nativeIds[0] +
            (action === "shutdown" ? "/stop?t=-1" : "/kill?signal=SIGKILL")),
    ]);
    expect(ids.size).toBe(action === "wake" ? 2 : 0);
  },
);

it("passes the observed external binding when an instance needs its physical parent", async () => {
  const { power, host } = setup();
  host.canRestoreParent.mockResolvedValue(true);
  host.view
    .mockResolvedValueOnce({ bindingId: "old", connected: false })
    .mockResolvedValue({ connected: true });
  host.request.mockResolvedValue({ state: "accepted" });
  expect((await power.request("a", "wake")).state).toBe("accepted");
  expect(host.request).toHaveBeenCalledWith("host", "wake", "old");
});
