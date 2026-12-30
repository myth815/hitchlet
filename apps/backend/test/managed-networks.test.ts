import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { roleScopes } from "@hitchlet/access";
import { fixtureServiceConsumer, fixtureSeedLogto } from "./fixtures/logto.js";
import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import type { ProvisionPlan } from "@hitchlet/execution-contract";
import { HitchletClient } from "@hitchlet/sdk";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { createLeaseService } from "../src/bootstrap/sqlite/leases.js";
import { createConsumerTicketLifecycle } from "../src/bootstrap/sqlite/consumer-ticket-lifecycle.js";
import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { NetBirdNetworkGateway } from "../src/bootstrap/network/netbird.js";
import { ManagedNetworks } from "../src/workflows/manage-network/managed-networks.js";

const teardown: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of teardown.splice(0).reverse()) await close();
});

class NetBirdApiFixture {
  networks = new Map<string, Record<string, unknown>>();
  routers = new Map<string, Record<string, unknown>[]>();
  resources = new Map<string, Record<string, unknown>[]>();
  posts: string[] = [];
  emptyList = (child: string) =>
    Response.json(child === "resources" ? null : []);

  fetch: typeof fetch = async (url, input) => {
    const path = new URL(url instanceof Request ? url.url : String(url))
      .pathname;
    if (path === "/api/peers/routing")
      return Response.json({ id: "routing", connected: true });
    if (path === "/api/groups/owner")
      return Response.json({ id: "owner", name: "Fixture owner" });
    const method = input?.method ?? "GET";
    const [, , , id, child, objectId] = path.split("/");
    const json = () => ({
      ...JSON.parse(String(input?.body)),
      id: randomUUID(),
    });
    if (method === "POST") this.posts.push(path);
    if (id === undefined) {
      if (method === "GET") return Response.json([...this.networks.values()]);
      const created = json();
      this.networks.set(created.id, created);
      return Response.json(created);
    }
    if (!this.networks.has(id)) return new Response(null, { status: 404 });
    if (!child && method === "DELETE") {
      this.networks.delete(id);
      this.routers.delete(id);
      this.resources.delete(id);
      return new Response(null, { status: 204 });
    }
    const store = child === "routers" ? this.routers : this.resources;
    const rows = store.get(id) ?? [];
    if (method === "GET")
      return child && !rows.length
        ? this.emptyList(child)
        : Response.json(rows);
    if (method === "POST") {
      const saved = json();
      store.set(id, [...rows, saved]);
      return Response.json(saved);
    }
    store.set(
      id,
      rows.filter((row) => row.id !== objectId),
    );
    return new Response(null, { status: 204 });
  };
}

class AddressedSimulator extends PersistentSimulator {
  private readonly addresses = new Map<string, string>();

  override async inspect(plan: ProvisionPlan) {
    const inspection = await super.inspect(plan);
    if (inspection.presence !== "present") return inspection;
    const id = plan.identity.allocationId;
    const ip =
      this.addresses.get(id) ?? "172.29.88." + (10 + this.addresses.size);
    this.addresses.set(id, ip);
    return {
      ...inspection,
      evidence: {
        ...inspection.evidence,
        objects: inspection.evidence.objects.map((object) =>
          object.kind === "container"
            ? { ...object, details: { ...object.details, ipv4: ip } }
            : object,
        ),
      },
    };
  }
}

async function scenario(
  covered = true,
  automaticProjects = true,
  routing = false,
) {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-networks-"));
  teardown.push(() => rm(root, { recursive: true, force: true }));
  const storage = await openStorage(join(root, "ledger"));
  teardown.push(() => storage.close());
  const seeded = await fixtureSeedLogto(
    storage,
    root,
    await initializeSimulatorLedger(storage),
  );
  const peerId = await fixtureServiceConsumer(storage, seeded.consumerId);
  await seeded.logto.writeMachines({
    administrator: {
      consumerId: seeded.serviceAdminId,
      scopes: roleScopes("admin"),
    },
    consumer: { consumerId: seeded.consumerId, scopes: roleScopes("consumer") },
    peer: { consumerId: peerId, scopes: roleScopes("consumer") },
  });
  const peer = await seeded.logto.token("peer");
  const installed = await storage.get<{ installation_id: string }>(
    "SELECT installation_id FROM installations",
  );
  const node = await storage.get<{ id: string }>("SELECT id FROM nodes");
  const store = new SQLiteManagedNetworks(storage);
  const api = new NetBirdApiFixture();
  const consumers: Record<string, string> = {
    [seeded.consumerId]: "owner",
    [peerId]: "owner",
  };
  const gateway = new NetBirdNetworkGateway(
    {
      managementOrigin: "https://fixture.invalid",
      gatewayId: randomUUID(),
      routingPeerId: "routing",
      automaticProjects,
      ...(routing && { dockerRoutingInterfaces: { [node!.id]: "wt0" } }),
      tokenFile: "unused-in-test",
      consumers,
      nodes: { [covered ? node!.id : randomUUID()]: ["172.29.88.0/24"] },
    },
    async () => "test-only",
    store.claimEffect.bind(store),
    api.fetch,
  );
  const managedNetworks = new ManagedNetworks(store, gateway);
  const simulator = join(root, "simulator");
  const app = await buildApp(
    loadConfig({
      DATA_DIR: root,
      SIMULATOR_DATA_DIR: simulator,
      EXECUTION_MODE: "simulator",
      HITCHLET_LOGTO_FILE: seeded.logto.configFile,
    }),
    { storage, managedNetworks },
  );
  teardown.push(() => app.close());
  const request = (
    token: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    payload?: unknown,
    key = randomUUID(),
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization: "Bearer " + token, "idempotency-key": key },
      ...(payload ? { payload } : {}),
    });
  const client = new HitchletClient("https://controller.invalid", {
    auth: { kind: "bearer", token: seeded.consumerToken },
    fetch: async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers));
      const parsed = new URL(String(url));
      const incoming = await app.inject({
        url: parsed.pathname + parsed.search,
        method: (init?.method as "GET" | "POST" | "PATCH" | "DELETE") ?? "GET",
        headers,
        ...(typeof init?.body === "string" ? { payload: init.body } : {}),
      });
      return new Response(incoming.body, {
        status: incoming.statusCode,
        headers: new Headers(
          Object.entries(incoming.headers).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ),
      });
    },
  });
  const service = createTicketService({
    storage,
    installationId: installed!.installation_id,
    controllerEpoch: 1,
    managedNetworks,
  });
  const execution = new AddressedSimulator(simulator);
  const worker = createOperationWorker({
    storage,
    execution,
    installationId: installed!.installation_id,
    controllerEpoch: 1,
    networkAttachments: managedNetworks,
  });
  const leases = createLeaseService(storage);
  const automatic = createConsumerTicketLifecycle(storage, leases);
  const claim = async () => {
    await automatic.reconcile();
    await leases.reconcilePending();
  };
  const consumer = seeded.consumerToken;
  const ticket = (id: string) => request(consumer, "GET", "/v1/tickets/" + id);
  const close = (id: string) =>
    request(consumer, "PATCH", "/v1/tickets/" + id, { desiredState: "closed" });
  return {
    api,
    consumers,
    storage,
    peer,
    peerId,
    nodeId: node!.id,
    store,
    client,
    request,
    service,
    worker,
    seeded,
    consumer,
    ticket,
    close,
    gateway,
    managedNetworks,
    claim,
  };
}

const linux = { environment: { mode: "requirements", os: "linux" } } as const;

it("shares one network through the real Ticket endpoint, then removes only the returning member", async () => {
  const s = await scenario();
  const created = {
    ...linux,
    network: { mode: "new", name: "Pair", lifetime: "while_in_use" },
  } as const;
  const key = randomUUID();
  const first = await s.request(
    s.consumer,
    "POST",
    "/v1/tickets",
    created,
    key,
  );
  expect(first.statusCode, first.body).toBe(202);
  const a = first.json().ticket.id as string;
  expect(
    (await s.request(s.consumer, "POST", "/v1/tickets", created, key)).json()
      .ticket.id,
  ).toBe(a);
  const catalog = await s.client.catalog();
  expect(catalog.managedNetworks).toHaveLength(1);
  const network = catalog.managedNetworks![0]!;
  const joined = { ...linux, network: { mode: "join", networkId: network.id } };
  expect(
    (
      await s.request(
        s.seeded.adminToken,
        "DELETE",
        "/v1/networks/" + network.id,
      )
    ).statusCode,
  ).toBe(404);
  expect(
    (await s.request(s.consumer, "DELETE", "/v1/networks/" + network.id))
      .statusCode,
  ).toBe(409);
  const second = await s.request(s.consumer, "POST", "/v1/tickets", joined);
  expect(second.statusCode, second.body).toBe(202);
  const b = second.json().ticket.id as string;

  await s.service.reserveNext();
  await s.service.reserveNext();
  await s.worker.reconcileOperations();
  await s.claim();
  const routeA = await s.store.member(a);
  const routeB = await s.store.member(b);
  expect(routeA?.state).toBe("attached");
  expect(routeB?.state).toBe("attached");
  expect(routeA?.network.id).toBe(routeB?.network.id);
  expect(routeA?.routeId).not.toBe(routeB?.routeId);
  expect(s.api.networks.size).toBe(1);
  const emitted = s.api.posts.length;
  expect(
    await s.gateway.ensureRoute(routeA!.network, a, routeA!.address!),
  ).toBe(routeA!.routeId);
  expect(s.api.posts).toHaveLength(emitted);
  await expect(
    s.gateway.removeRoute(routeA!.network, a, routeA!.address!, randomUUID()),
  ).rejects.toThrow("netbird_route_identity_changed");

  expect(s.api.resources.get(routeA!.network.upstreamId!)).toHaveLength(2);

  const altered = s.api.resources
    .get(routeA!.network.upstreamId!)!
    .find((row) => row.id === routeA?.routeId)!;
  const previousName = altered.name;
  altered.name = "renamed-in-provider";
  await expect(
    s.gateway.removeRoute(
      routeA!.network,
      a,
      routeA!.address!,
      routeA!.routeId!,
    ),
  ).rejects.toThrow("netbird_route_identity_changed");
  altered.name = previousName;

  expect((await s.ticket(a)).json().status).toBe("ready");
  expect((await s.ticket(b)).json().status).toBe("ready");

  expect((await s.close(a)).statusCode).toBeLessThan(300);
  await s.worker.reconcileCleanupLane();
  expect((await s.store.member(a))?.state).toBe("detached");
  expect((await s.store.member(b))?.state).toBe("attached");
  expect((await s.ticket(b)).json().status).toBe("ready");
  expect(s.api.resources.get(routeA!.network.upstreamId!)).toEqual([
    expect.objectContaining({ id: routeB?.routeId }),
  ]);
  expect(s.api.networks.size).toBe(1);

  expect((await s.close(b)).statusCode).toBeLessThan(300);
  await s.worker.reconcileCleanupLane();
  expect(s.api.networks.size).toBe(0);
  expect(await s.store.get(network.id)).toMatchObject({ state: "closed" });
  expect((await s.client.catalog()).managedNetworks).toEqual([]);
  expect(
    (await s.request(s.consumer, "POST", "/v1/tickets", joined)).statusCode,
  ).toBe(404);
});

it("rejects uncertain resource lists before deleting the parent network", async () => {
  const s = await scenario();
  const { ticket } = await s.client.tickets.acquire({
    ...linux,
    network: { mode: "new", name: "Pair", lifetime: "while_in_use" },
  });
  const network = (await s.store.member(ticket.id))!.network;
  const upstreamId = await s.gateway.ensureNetwork(network);
  const owned = { ...network, upstreamId };

  for (const response of [
    Response.json(null, { status: 202 }),
    new Response(null, { status: 204 }),
    Response.json(null, { status: 500 }),
    new Response("null"),
    Response.json({}),
    Response.json([{}]),
  ]) {
    s.api.emptyList = () => response;
    await expect(s.gateway.removeNetwork(owned)).rejects.toThrow();
    expect(s.api.networks.has(upstreamId)).toBe(true);
  }

  s.api.emptyList = () => Response.json(null);
  await expect(
    s.gateway.removeRoute(
      { ...owned, attempted: ["member_" + ticket.id.replaceAll("-", "")] },
      ticket.id,
      "172.29.88.10",
    ),
  ).rejects.toThrow("netbird_route_create_outcome_unknown");

  // A null router list cannot establish that the network is safe to delete.
  s.api.routers.delete(upstreamId);
  await expect(s.gateway.removeNetwork(owned)).rejects.toThrow();
  expect(s.api.networks.has(upstreamId)).toBe(true);

  s.api.emptyList = () => Response.json([]);
  await s.gateway.removeNetwork(owned);
  expect(s.api.networks.has(upstreamId)).toBe(false);
});

it("keeps a persistent network available after a never-provisioned member returns", async () => {
  const s = await scenario();
  const first = await s.request(s.consumer, "POST", "/v1/tickets", {
    ...linux,
    network: { mode: "new", name: "Persistent", lifetime: "persistent" },
  });
  expect(first.statusCode, first.body).toBe(202);
  const id = first.json().ticket.id;
  const networkId = (await s.client.catalog()).managedNetworks![0]!.id;
  expect((await s.close(id)).statusCode).toBeLessThan(300);
  expect((await s.store.member(id))?.state).toBe("detached");
  expect(await s.store.get(networkId)).toMatchObject({ state: "open" });
  expect(await s.client.closeManagedNetwork(networkId)).toEqual({
    networkId,
    state: "closed",
  });
  const ordinary = await s.request(s.consumer, "POST", "/v1/tickets", linux);
  expect(ordinary.statusCode, ordinary.body).toBe(202);
  expect(
    (await s.store.member(ordinary.json().ticket.id))?.network,
  ).toMatchObject({ lifetime: "while_in_use", shareable: true });
  expect(
    (await s.store.member(ordinary.json().ticket.id))?.network.id,
  ).not.toBe(networkId);
  expect(s.api.posts).toEqual([]);
});

async function additionalProfile(s: Awaited<ReturnType<typeof scenario>>) {
  const profile = randomUUID(),
    revision = randomUUID();
  await s.storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO network_profiles(id,name,created_at_ms) VALUES(?,?,?)",
      params: [profile, "Z other", Date.now()],
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) SELECT ?,?,1,policy_json,? FROM network_profile_revisions WHERE profile_id=?",
      params: [revision, profile, Date.now(), s.seeded.networkProfileId],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: "UPDATE network_profiles SET current_revision_id=? WHERE id=?",
      params: [revision, profile],
    },
    {
      kind: "run",
      sql: "UPDATE consumers SET authorization_json=json_insert(authorization_json,'$.networkProfileIds[#]',?),version=version+1 WHERE id=?",
      params: [profile, s.peerId],
      expectChanges: 1,
    },
  ]);
  return { profile, revision };
}

it.each(["exact", "environment"])(
  "reserves %s with a non-default profile for another Consumer without transferring ticket rights",
  async (mode) => {
    const s = await scenario();
    const { profile, revision } = await additionalProfile(s);
    const first = await s.client.tickets.acquire(linux);
    const id = first.ticket.id;
    const networkId = (await s.store.member(id))!.network.id;
    const network = { mode: "join", networkId } as const;
    const exact = {
      image: { versionId: s.seeded.imageVersionId },
      resources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 128 },
      kind: "container",
    } as const;
    const body = {
      ...(mode === "exact" ? exact : linux),
      networkProfileId: profile,
      network,
    };
    const denied = await s.request(s.consumer, "POST", "/v1/tickets", body);
    expect(denied.statusCode, denied.body).toBeGreaterThanOrEqual(400);
    expect(denied.statusCode).toBeLessThan(500);
    expect(
      (await s.request(s.peer, "GET", "/v1/tickets/" + id)).statusCode,
    ).toBe(404);
    expect(await s.store.list(s.peerId)).toEqual([]);
    const preview = await s.request(
      s.peer,
      "POST",
      "/v1/catalog/preview",
      body,
    );
    expect(preview.statusCode, preview.body).toBe(200);
    expect(await s.store.list(s.peerId)).toEqual([]);
    const key = randomUUID();
    const submit = () => s.request(s.peer, "POST", "/v1/tickets", body, key);
    const [a, b] = await Promise.all([submit(), submit()]);
    expect(a.statusCode, a.body).toBe(202);
    expect(b.statusCode, b.body).toBe(202);
    const joined = a.json().ticket.id;
    expect(b.json().ticket.id).toBe(joined);
    const read = await s.request(s.peer, "GET", "/v1/tickets/" + joined);
    expect(read.json().acceptedRequest).toMatchObject({
      networkProfileId: profile,
      managedNetwork: { networkId },
    });
    expect(
      await s.storage.get(
        "SELECT network_profile_revision_id FROM tickets WHERE id=?",
        [joined],
      ),
    ).toEqual({ network_profile_revision_id: revision });
    expect((await s.store.list(s.peerId)).map((n) => n.id)).toEqual([
      networkId,
    ]);
    expect(
      (
        await s.request(
          s.peer,
          "POST",
          "/v1/tickets",
          { ...body, networkProfileId: s.seeded.networkProfileId },
          key,
        )
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await s.request(
          s.peer,
          "POST",
          "/v1/tickets",
          { ...body, network: { ...network, networkId: randomUUID() } },
          key,
        )
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await s.request(s.peer, "PATCH", "/v1/tickets/" + id, {
          desiredState: "closed",
        })
      ).statusCode,
    ).toBe(404);
    await s.close(id);
    expect(await s.store.list(s.seeded.consumerId)).toEqual([]);
    expect((await s.store.list(s.peerId)).map((n) => n.id)).toEqual([
      networkId,
    ]);
    expect(
      (
        await s.request(s.peer, "PATCH", "/v1/tickets/" + joined, {
          desiredState: "closed",
        })
      ).statusCode,
    ).toBeLessThan(300);
    expect(
      (await s.request(s.peer, "POST", "/v1/tickets", body)).statusCode,
    ).toBe(404);
    expect(
      (await s.request(s.peer, "POST", "/v1/tickets", body, key)).json().ticket
        .id,
    ).toBe(joined);
    expect(
      await s.storage.get("SELECT count(*) AS n FROM managed_network_members"),
    ).toEqual({ n: 2n });
    expect(s.api.posts).toEqual([]);
  },
);

it("preserves ordinary placement outside gateway coverage without silently ignoring explicit membership", async () => {
  const s = await scenario(false);
  const exact = {
    kind: "container",
    image: { versionId: s.seeded.imageVersionId },
    allowedNodeIds: [s.nodeId],
    networkProfileId: s.seeded.networkProfileId,
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
  };
  for (const request of [
    exact,
    {
      ...linux,
      placement: { engineId: s.nodeId },
      network: { profileId: s.seeded.networkProfileId },
    },
  ]) {
    const ordinary = await s.request(
      s.consumer,
      "POST",
      "/v1/tickets",
      request,
    );
    expect(ordinary.statusCode, ordinary.body).toBe(202);
    expect(await s.store.member(ordinary.json().ticket.id)).toBeUndefined();
    const explicit = await s.request(s.consumer, "POST", "/v1/tickets", {
      ...request,
      network: { mode: "new", name: "test", lifetime: "while_in_use" },
    });
    expect(explicit.statusCode, explicit.body).toBeGreaterThanOrEqual(400);
    expect(explicit.statusCode).toBeLessThan(500);
  }
  expect(await s.store.list(s.seeded.consumerId)).toEqual([]);
});

it("does not publish an ordinary application through an existing explicit-only gateway", async () => {
  const s = await scenario(true, false);
  const first = await s.client.tickets.acquire(linux);
  expect(await s.store.member(first.ticket.id)).toBeUndefined();
  const other = await s.client.tickets.acquire({
    ...linux,
    network: { mode: "new", name: "pair", lifetime: "while_in_use" },
  });
  expect((await s.store.member(other.ticket.id))?.network.shareable).toBe(true);
  expect(s.api.posts).toEqual([]);
});

it("orders concurrent last returns and new reservations without orphaning either ticket", async () => {
  const s = await scenario();
  for (let round = 0; round < 12; round++) {
    const first = await s.client.tickets.acquire(linux);
    const id = first.ticket.id;
    const networkId = (await s.store.member(id))!.network.id;
    const body = { ...linux, network: { mode: "join", networkId } };
    const key = randomUUID();
    const join = () => s.request(s.peer, "POST", "/v1/tickets", body, key);
    const [returned, reply] = await Promise.all([s.close(id), join()]);
    expect(returned.statusCode).toBeLessThan(300);
    expect([202, 404], reply.body).toContain(reply.statusCode);
    const replay = await join();
    expect(replay.statusCode).toBe(reply.statusCode);
    if (reply.statusCode === 202) {
      const joined = reply.json().ticket.id;
      expect(replay.json().ticket.id).toBe(joined);
      expect((await s.store.get(networkId))?.state).toBe("open");
      expect(
        (
          await s.request(s.peer, "PATCH", "/v1/tickets/" + joined, {
            desiredState: "closed",
          })
        ).statusCode,
      ).toBeLessThan(300);
    }
    expect(await s.store.get(networkId, s.peerId)).toBeUndefined();
    expect(
      await s.storage.get(
        "SELECT count(*) AS n FROM managed_network_members WHERE network_id=? AND state<>'detached'",
        [networkId],
      ),
    ).toEqual({ n: 0n });
  }
  expect(await s.storage.all("PRAGMA foreign_key_check")).toEqual([]);
  expect(s.api.posts).toEqual([]);
}, 15000);

it.each(["removed", "changed"])(
  "rechecks a joining applicant whose authorization was %s before publication",
  async (change) => {
    const s = await scenario();
    const first = await s.client.tickets.acquire(linux);
    const id = first.ticket.id;
    const networkId = (await s.store.member(id))!.network.id;
    const join = { ...linux, network: { mode: "join", networkId } };
    const accepted = await s.request(s.peer, "POST", "/v1/tickets", join);
    expect(accepted.statusCode).toBe(202);
    const member = accepted.json().ticket.id;
    expect((await s.store.member(member))?.consumerId).toBe(s.peerId);
    if (change === "removed") delete s.consumers[s.peerId];
    else s.consumers[s.peerId] = "other";
    expect((await s.managedNetworks.list(s.peerId)) ?? []).toEqual([]);
    expect(
      (await s.request(s.peer, "POST", "/v1/tickets", join)).statusCode,
    ).toBe(422);
    await s.close(id);
    await s.service.reserveNext();
    await s.worker.reconcileOperations();
    expect(s.api.posts).toEqual([]);
    expect((await s.store.member(member))?.state).not.toBe("attached");
  },
);

it("keeps cleanup bound to the original resource group after remapping", async () => {
  const s = await scenario();
  const first = await s.client.tickets.acquire(linux);
  await s.service.reserveNext();
  await s.worker.reconcileOperations();
  const id = first.ticket.id;
  expect((await s.store.member(id))?.state).toBe("attached");
  s.consumers[s.seeded.consumerId] = "other";
  await s.close(id);
  await s.worker.reconcileCleanupLane();
  expect((await s.store.member(id))?.state).toBe("detached");
  expect(s.api.networks.size).toBe(0);
});

it("requires the current applicant scope and observed routing interface before publishing", async () => {
  const s = await scenario(true, true, true);
  const r = await s.request(s.consumer, "POST", "/v1/tickets", linux);
  const id = r.json().ticket.id;
  expect(await s.managedNetworks.bridgeIngress(id, s.nodeId)).toBe("wt0");
  expect(
    await s.managedNetworks.bridgeIngress(randomUUID(), s.nodeId),
  ).toBeUndefined();
  await expect(
    s.managedNetworks.attach(
      id,
      s.nodeId,
      [
        {
          kind: "network_policy",
          ownership: "owned",
          details: { requestedIngress: "wt0" },
        } as import("@hitchlet/execution-contract").OwnedResource,
      ],
      async () => {},
    ),
  ).rejects.toThrow("managed_network_ingress_unverified");
  s.consumers[s.seeded.consumerId] = "changed";
  await expect(s.managedNetworks.bridgeIngress(id, s.nodeId)).rejects.toThrow(
    "managed_network_access_changed",
  );
  expect(s.api.posts).toEqual([]);
});

it("does not retrofit old bridges or grant a persistent network a trusted interface", async () => {
  const s = await scenario(true, true, true);
  const created = await s.request(s.consumer, "POST", "/v1/tickets", {
    ...linux,
    network: { mode: "new", name: "Keep", lifetime: "persistent" },
  });
  expect(created.statusCode).toBe(202);
  const id = created.json().ticket.id;
  expect(await s.managedNetworks.bridgeIngress(id, s.nodeId)).toBeUndefined();
  await s.service.reserveNext();
  await s.worker.reconcileOperations();
  expect((await s.store.member(id))?.state).toBe("attached");
});
