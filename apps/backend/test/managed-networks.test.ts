import { EndpointApi } from "./fixtures/netbird-endpoints.js";
import type { ManagedNetwork } from "@hitchlet/resources/managed-network";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { DOCKER_FILTERED_SCOPES } from "@hitchlet/inventory";
import { roleScopes } from "@hitchlet/access";
import { fixtureServiceConsumer, fixtureSeedLogto } from "./fixtures/logto.js";
import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import type {
  ProvisionPlan,
  OwnedResource,
} from "@hitchlet/execution-contract";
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
  refuse: string | undefined;
  delay: string | undefined;
  delayed?: { id: string };
  loseDelete: string | undefined;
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
    if (method === "POST") {
      this.posts.push(path);
      if (this.refuse && path.endsWith("/" + this.refuse))
        return new Response(null, { status: 403 });
      if (this.delay && path.endsWith("/" + this.delay)) {
        this.delayed = json();
        return new Response(null, { status: 503 });
      }
    }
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
      if (this.loseDelete === "networks") throw Error("lost deletion response");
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
    if (this.loseDelete === "resources") throw Error("lost deletion response");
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
  deferredTransport = false,
  dualNode?: string,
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
      nodes: {
        [covered ? node!.id : randomUUID()]: ["172.29.88.0/24"],
        ...(dualNode && { [dualNode]: ["172.29.89.0/24"] }),
      },
      ...(dualNode && {
        dockerEndpoints: {
          [dualNode]: {
            launcherFile: "/fixture/unused",
            launcherSha256: "a".repeat(64),
            origin: "http://192.0.2.2:18080",
            image: "netbirdio/netbird@sha256:" + "a".repeat(64),
          },
        },
      }),
    },
    async () => "test-only",
    store.claimEffect.bind(store),
    api.fetch,
  );
  const managedNetworks = new ManagedNetworks(store, gateway);
  // Only the synthetic enrollment tests supply an endpoint outside the
  // SSH-only simulator, using the historical contract without placement hints.
  if (deferredTransport) {
    const select = managedNetworks.select.bind(managedNetworks);
    vi.spyOn(managedNetworks, "select").mockImplementation(async (...args) => {
      const plan = await select(...args);
      if (!plan) return undefined;
      const { docker: _docker, ...legacy } = plan;
      return legacy;
    });
  }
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
    execution,
    claim,
  };
}

const linux = { environment: { mode: "requirements", os: "linux" } } as const;

it.each(["tart", "hyperv"] as const)(
  "keeps bridge projects shareable for containers and scopes the Linux VM directory to %s",
  async (provider) => {
    const s = await scenario();
    const created = await s.request(s.consumer, "POST", "/v1/tickets", {
      ...linux,
      network: { mode: "new", name: "Bridge", lifetime: "while_in_use" },
    });
    expect(created.statusCode, created.body).toBe(202);
    const ticketId = created.json().ticket.id as string;
    await s.store.pinRoute(ticketId);
    const ordinary = await s.client.catalog();
    expect(ordinary).not.toHaveProperty("linuxVmNetworkNodes");
    expect(ordinary.managedNetworks?.[0]).not.toHaveProperty("containerOnly");

    // Same machine, architecture and gateway as Docker, distinct VM runtime.
    const guest = randomUUID(),
      runtime = randomUUID(),
      connection = randomUUID();
    const tart = provider === "tart";
    await s.storage.run(
      "UPDATE machines SET architecture=?,host_os=? WHERE id=(SELECT machine_id FROM nodes WHERE id=?)",
      [tart ? "arm64" : "amd64", tart ? "macos" : "windows", s.nodeId],
    );
    await s.storage.run(
      "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,?,?,?,?)",
      [runtime, provider, provider + "_host", runtime, Date.now()],
    );
    await s.storage.run(
      "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id) VALUES(?,?,?)",
      [connection, provider, runtime],
    );
    await s.storage.run(
      "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,config_json) SELECT ?,machine_id,'Guest',?,?,?,pool_id,'enabled',? FROM nodes WHERE id=?",
      [
        guest,
        provider,
        connection,
        runtime,
        JSON.stringify({ executionMode: provider }),
        s.nodeId,
      ],
    );
    vi.spyOn(
      s.gateway.endpoints,
      tart ? "guestOrigins" : "hypervGuestOrigins",
    ).mockReturnValue({
      [s.nodeId]: "https://other.invalid",
      [guest]: "https://guest.invalid",
    });
    expect(await s.client.catalog()).not.toHaveProperty("linuxVmNetworkNodes");
    await s.storage.run(
      "UPDATE consumers SET authorization_json=json_insert(authorization_json,'$.nodeIds[#]',?) WHERE id=?",
      [guest, s.seeded.consumerId],
    );
    const catalog = await s.client.catalog();
    expect(catalog.linuxVmNetworkNodes).toEqual([guest]);
    expect(catalog.managedNetworks).toMatchObject([
      { name: "Bridge", shareable: true, containerOnly: true },
    ]);
    expect(JSON.stringify(catalog)).not.toMatch(
      /guest\.invalid|other\.invalid|transport|setupKey|managementOrigin|provider|guestOrigins/i,
    );
    await s.storage.run("UPDATE nodes SET admission='draining' WHERE id=?", [
      guest,
    ]);
    expect(await s.client.catalog()).not.toHaveProperty("linuxVmNetworkNodes");
  },
);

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
    await s.gateway.ensureRoute(routeA!.network, a, routeA!.address!, s.store),
  ).toBe(routeA!.routeId);
  expect(s.api.posts).toHaveLength(emitted);
  await expect(
    s.gateway.removeRoute(
      routeA!.network,
      a,
      routeA!.address!,
      randomUUID(),
      s.store,
    ),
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
      s.store,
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

it("deletes a routed workload before withdrawal and keeps its subnet reserved across an outage", async () => {
  const s = await scenario();
  const { ticket } = await s.client.tickets.acquire(linux);
  await s.service.reserveNext();
  await s.worker.reconcileOperations();
  await s.claim();
  const before = (await s.store.member(ticket.id))!;
  expect(before.state).toBe("attached");
  const destroy = vi.spyOn(s.execution, "destroy");
  const withdrawal = vi
    .spyOn(s.gateway, "removeRoute")
    .mockRejectedValueOnce(new Error("management offline"));
  await s.close(ticket.id);
  await s.worker.reconcileCleanupLane();

  const resources = destroy.mock.calls.map(([, r]) => r.kind);
  expect(resources).toContain("container");
  expect(resources).not.toContain("network_policy");
  expect(withdrawal.mock.invocationCallOrder[0]!).toBeGreaterThan(
    Math.max(...destroy.mock.invocationCallOrder),
  );
  expect(await s.store.member(ticket.id)).toMatchObject({
    address: before.address,
    routeId: before.routeId,
    state: "attached",
  });
  const read = () =>
    s.storage.get<{
      op: string;
      phase: string;
      capacity: string;
      lease: string;
    }>(
      `SELECT o.id op,t.phase,c.state capacity,l.state lease
     FROM tickets t JOIN allocations a ON a.ticket_id=t.id JOIN capacity_claims c ON c.allocation_id=a.id
     JOIN leases l ON l.ticket_id=t.id JOIN operations o ON o.allocation_id=a.id
     WHERE t.id=? AND o.kind='allocation.cleanup'`,
      [ticket.id],
    );
  const pending = (await read())!;
  expect(pending).toMatchObject({
    phase: "releasing",
    capacity: "committed",
    lease: "revoking",
  });
  await s.storage.run("UPDATE operations SET next_check_at_ms=0 WHERE id=?", [
    pending.op,
  ]);
  await s.worker.reconcileCleanupLane();
  expect(destroy.mock.calls.at(-1)?.[1].kind).toBe("network_policy");
  expect(withdrawal.mock.invocationCallOrder[1]!).toBeLessThan(
    destroy.mock.invocationCallOrder.at(-1)!,
  );
  expect(await read()).toEqual({
    op: pending.op,
    phase: "released",
    capacity: "released",
    lease: "revoked",
  });
  expect((await s.store.member(ticket.id))?.state).toBe("detached");
  expect(s.api.networks.size).toBe(0);
});

it.each(["networks", "routers", "resources"])(
  "releases the original reservation after a definitive %s refusal",
  async (target) => {
    const s = await scenario();
    const { ticket } = await s.client.tickets.acquire(linux);
    const id = (await s.store.member(ticket.id))!.network.id;
    s.api.refuse = target;
    await s.service.reserveNext();
    await s.worker.reconcileOperations();
    expect(s.api.posts.at(-1)).toMatch(new RegExp("/" + target + "$"));
    s.api.refuse = undefined;
    await s.close(ticket.id);
    await s.worker.reconcileCleanupLane();
    expect((await s.store.member(ticket.id))?.state).toBe("detached");
    expect((await s.store.get(id))?.state).toBe("closed");
    expect(s.api.networks.size).toBe(0);
    expect(
      await s.storage.get(
        "SELECT c.state FROM capacity_claims c JOIN allocations a ON c.allocation_id=a.id WHERE a.ticket_id=?",
        [ticket.id],
      ),
    ).toEqual({ state: "released" });
  },
);

it.each(["networks", "resources"])(
  "keeps the late %s identity across a lost DELETE reply",
  async (target) => {
    const s = await scenario();
    const { ticket } = await s.client.tickets.acquire(linux);
    const id = (await s.store.member(ticket.id))!.network.id;
    s.api.delay = target;
    await s.service.reserveNext();
    await s.worker.reconcileOperations();
    const late = s.api.delayed!;
    expect(late?.id).toBeTruthy();
    await s.close(ticket.id);
    const drain = async () => {
      await s.storage.run(
        "UPDATE operations SET next_check_at_ms=0 WHERE kind='allocation.cleanup'",
      );
      await s.worker.reconcileCleanupLane();
    };
    await drain();
    const route = target === "resources";
    if (route) {
      const member = (await s.store.member(ticket.id))!;
      expect(member.state).toBe("attaching");
      expect(member.routeId).toBeNull();
      expect(member.address).toBeTruthy();
      s.api.resources.set(member.network.upstreamId!, [late]);
    } else {
      expect((await s.store.get(id))?.state).toBe("closing");
      s.api.networks.set(late.id, late);
    }
    s.api.loseDelete = target;
    await drain();
    const member = (await s.store.member(ticket.id))!;
    expect(route ? member.routeId : member.network.upstreamId).toBe(late.id);
    await drain();
    expect((await s.store.get(id))?.state).toBe("closed");
    expect(s.api.networks.size).toBe(0);
    expect(s.api.posts.filter((p) => p.endsWith("/" + target))).toHaveLength(1);
  },
);

it("rejects uncertain resource lists before deleting the parent network", async () => {
  const s = await scenario();
  const { ticket } = await s.client.tickets.acquire({
    ...linux,
    network: { mode: "new", name: "Pair", lifetime: "while_in_use" },
  });
  const network = (await s.store.member(ticket.id))!.network;
  const upstreamId = await s.gateway.ensureNetwork(network, s.store);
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
    await expect(s.gateway.removeNetwork(owned, s.store)).rejects.toThrow();
    expect(s.api.networks.has(upstreamId)).toBe(true);
  }

  s.api.emptyList = () => Response.json(null);
  await expect(
    s.gateway.removeRoute(
      { ...owned, attempted: ["member_" + ticket.id.replaceAll("-", "")] },
      ticket.id,
      "172.29.88.10",
      undefined,
      s.store,
    ),
  ).rejects.toThrow("netbird_route_create_outcome_unknown");

  // A null router list cannot establish that the network is safe to delete.
  s.api.routers.delete(upstreamId);
  await expect(s.gateway.removeNetwork(owned, s.store)).rejects.toThrow();
  expect(s.api.networks.has(upstreamId)).toBe(true);

  s.api.emptyList = () => Response.json([]);
  await s.gateway.removeNetwork(owned, s.store);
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

function ownedFixture(
  kind: OwnedResource["kind"],
  id: string,
  allocationId: string,
  details: Record<string, unknown> = {},
): OwnedResource {
  const digest = "sha256:" + "a".repeat(64);
  return {
    id,
    kind,
    ownership: "owned",
    details,
    identity: {
      allocationId,
      generation: 1,
      controlVersion: 1,
      purpose: "tenant",
      installationId: "fixture",
      operationId: "create-" + allocationId,
      runtimeIdentityId: "runtime",
      connectionRevisionId: "connection",
    },
    contractHash: digest,
    evidence: {
      artifactDigest: digest,
      resourcesHash: digest,
      networkHash: digest,
      mountsHash: digest,
      accessProtocol: "ssh",
    },
  };
}

it("publishes neither a lone gateway nor an ambiguous group", async () => {
  const s = await scenario();
  const { ticket } = await s.client.tickets.acquire(linux);
  const role = (memberName: string, ipv4: string) =>
    ownedFixture("container", ipv4, ticket.id, { memberName, ipv4 });
  for (const objects of [
    [role("gateway", "172.29.88.3")],
    [role("workload", "172.29.88.2"), role("workload", "172.29.88.4")],
  ]) {
    await expect(
      s.managedNetworks.attach(ticket.id, s.nodeId, objects, async () => {}),
    ).rejects.toThrow("managed_network_workload_address_unverified");
  }
  expect(s.api.posts).toEqual([]);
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
      [ownedFixture("network_policy", "rule", id, { requestedIngress: "wt0" })],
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

async function endpointScenario(
  projectExits?: Record<
    string,
    { routeId: string; peerId: string; ip: string; groupId: string }
  >,
  directory = false,
  negativeResolver?: { ip: string; port: number },
) {
  const s = await scenario(true, true, false, true);
  const api = new EndpointApi();
  const { readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const launcherFile = new URL(import.meta.url).pathname;
  const config = {
    launcherFile,
    launcherSha256: createHash("sha256")
      .update(await readFile(launcherFile))
      .digest("hex"),
    origin: "http://192.0.2.1:18080",
    image: "netbirdio/netbird@sha256:" + "0".repeat(64),
  };
  const gatewayId = (await s.gateway.authorize(s.seeded.consumerId))!.gatewayId;
  const gateway = new NetBirdNetworkGateway(
    {
      managementOrigin: "https://fixture.invalid",
      gatewayId,
      routingPeerId: "routing",
      tokenFile: "unused",
      consumers: s.consumers,
      nodes: { [s.nodeId]: ["172.29.88.0/24"] },
      tartLinuxEndpoints: { [s.nodeId]: "https://guest.invalid" },
      tartMacosEndpoints: { [s.nodeId]: "https://mac.invalid" },
      hypervLinuxEndpoints: { [s.nodeId]: "https://ubuntu.invalid" },
      dockerEndpoints: {
        [s.nodeId]: directory
          ? { ...config, isolated: { port: 51820, remoteIpv4: "192.0.2.10" } }
          : config,
      },
      ...(directory && {
        projectDirectory: {
          domain: "test.internal",
          ...(negativeResolver && { negativeResolver }),
          developers: {
            [s.seeded.consumerId]: {
              enrollmentId: randomUUID(),
              peerId: "desktop",
            },
          },
        },
      }),
      ...(projectExits && { projectExits }),
    },
    async () => "fixture",
    s.store.claimEffect.bind(s.store),
    api.fetch,
  );
  const managed = new ManagedNetworks(s.store, gateway);
  const reserve = async (networkId?: string, token?: string) => {
    const request = {
      ...linux,
      ...(networkId ? { network: { mode: "join" as const, networkId } } : {}),
    };
    const ticket = token
      ? (await s.request(token, "POST", "/v1/tickets", request)).json().ticket
      : (await s.client.tickets.acquire(request)).ticket;
    await s.service.reserveNext();
    const allocation = await s.storage.get<{ id: string }>(
      "SELECT id FROM allocations WHERE ticket_id=?",
      [ticket.id],
    );
    // Stand in for the operation claim. No Docker or NetBird process is used in this test.
    await s.storage.run(
      "UPDATE tickets SET phase='provisioning' WHERE id=? AND phase='reserved'",
      [ticket.id],
    );
    return {
      id: ticket.id,
      allocation: allocation!.id,
      network: (await s.store.member(ticket.id))!.network.id,
    };
  };
  // Supply only the durable terminal transition of the physical-return fixture.
  const release = async (id: string) => {
    await s.storage.run(
      "UPDATE tickets SET phase='released',cleanup_status='complete',released_at_ms=? WHERE id=? AND phase='releasing'",
      [Date.now(), id],
    );
    await managed.reconcile();
  };
  return {
    ...s,
    api,
    managed,
    managedGateway: gateway,
    reserve,
    config,
    release,
  };
}

const projectDns = { ip: "100.80.0.56", port: 5353 };
async function directoryScenario(
  paired = false,
  negativeResolver?: typeof projectDns,
) {
  const s = await endpointScenario(undefined, true, negativeResolver);
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(
    a.id,
    s.nodeId,
    paired ? "group" : "workload",
  ))!;
  await endpoint.enroll("workload", a.allocation, 1);
  const key = s.api.rows["setup-keys"]![0]!;
  key.used_times = 1;
  const proof = {
    address: "100.80.2.11",
    peerContainerId: "peer",
    publicKey: "test-public",
    fqdn: endpoint.hostname + ".netbird.selfhosted",
  };
  s.api.rows.peers!.push({
    id: "issued",
    name: endpoint.hostname,
    connected: true,
    ip: proof.address,
    dns_label: proof.fqdn,
    groups: key.auto_groups,
  });
  await endpoint.confirm(proof);
  const workload = ownedFixture("container", "workload", a.allocation, {
    projectPeerId: "peer",
    ...(paired && { memberName: "workload" }),
  });
  const objects = paired
    ? [
        { ...workload, id: "gateway", details: { memberName: "gateway" } },
        workload,
      ]
    : [workload];
  const publish = () =>
    s.managed.attach(a.id, s.nodeId, objects, async () => {});

  return { s, a, publish };
}
async function claimFixture(
  s: Awaited<ReturnType<typeof endpointScenario>>,
  ticketId: string,
) {
  const now = Date.now();
  await s.storage.run(
    "UPDATE leases SET state='active',claimed_at_ms=?,claim_by_ms=?,expires_at_ms=?,renew_until_ms=? WHERE ticket_id=?",
    [now, now + 60000, now + 120000, now + 120000, ticketId],
  );
  await s.storage.run(
    "UPDATE tickets SET phase='ready',ready_at_ms=? WHERE id=?",
    [now, ticketId],
  );
  await s.storage.run(
    "UPDATE allocations SET observed_state='running' WHERE ticket_id=?",
    [ticketId],
  );
}

it("lets a claimed guest read another owner's publication without publishing its own service", async () => {
  const { s, a, publish } = await directoryScenario();
  await publish();
  await claimFixture(s, a.id);
  const b = await s.reserve(a.network, s.peer);
  const { verify, proof } = await confirmedGuest(s, b, a.network);
  await verify(proof);
  const directory = async () =>
    (await s.managed.list(s.peerId))?.[0]?.directory;
  expect(await directory()).toBeUndefined();
  await claimFixture(s, b.id);
  const host = (await s.store.member(a.id))!.endpoint!.publication!.hostname;
  expect((await directory())?.members).toEqual([
    { hostname: host, own: false, services: [] },
  ]);
  await s.storage.run("UPDATE leases SET state='revoking' WHERE ticket_id=?", [
    b.id,
  ]);
  expect(await directory()).toBeUndefined();
  expect(
    (await s.managed.list(s.seeded.consumerId))?.[0]?.directory?.members,
  ).toHaveLength(1);
});

it("retains only a confirmed developer during unknown observation and revokes it on lease end", async () => {
  const { s, a, publish } = await directoryScenario();
  await publish();
  await claimFixture(s, a.id);
  const n = (await s.store.get(a.network))!;
  const binding =
    s.managedGateway.endpoints.directory!.developers[s.seeded.consumerId]!;
  const group = s.api.rows.groups!.find((g) => g.id === n.zone!.groupId)!;
  vi.spyOn(s.store, "developerStatus").mockResolvedValue("online");
  s.api.rows.peers!.push({ id: binding.peerId, connected: true, groups: [] });
  await s.storage.run(
    "UPDATE allocations SET observed_state='unknown' WHERE ticket_id=?",
    [a.id],
  );
  await s.managed.reconcile();
  expect(group.peers ?? []).toEqual([]);
  await s.storage.run(
    "UPDATE allocations SET observed_state='running' WHERE ticket_id=?",
    [a.id],
  );
  await s.managed.reconcile();
  expect(group.peers).toEqual([binding.peerId]);
  await s.storage.run(
    "UPDATE allocations SET observed_state='unknown' WHERE ticket_id=?",
    [a.id],
  );
  await s.managed.reconcile();
  expect(group.peers).toEqual([binding.peerId]);
  expect(
    (await s.managed.list(s.seeded.consumerId))?.[0]?.directory,
  ).toBeUndefined();
  await s.storage.run("UPDATE leases SET state='revoking' WHERE ticket_id=?", [
    a.id,
  ]);
  await s.managed.reconcile();
  expect(group.peers).toEqual([]);
});

it("reuses a claimed DNS record after reply loss and withdraws a developer on final stop-admission", async () => {
  const { s, a, publish } = await directoryScenario();
  s.api.lose.add("dns/zones");
  s.api.lose.add("records");
  await publish();
  await publish();
  expect(s.api.posts.filter((kind) => kind === "records")).toHaveLength(1);
  const member = (await s.store.member(a.id))!;
  const zone = member.network.zone!;
  expect(member.endpoint!.publication?.hostname).toMatch(
    /^w-[a-f0-9]{32}\.n-[a-f0-9]{32}\.test\.internal$/,
  );
  expect(member.endpoint!.publication?.records).toHaveLength(1);
  // The controller cannot display a service or grant a new device before a live claimed lease.
  expect(
    (await s.managed.list(s.seeded.consumerId))![0]?.directory,
  ).toBeUndefined();
  const device = {
    peerId: "desktop",
    consumerId: s.seeded.consumerId,
    enrollmentId: randomUUID(),
  };
  expect(await s.store.developerStatus(device.enrollmentId)).toBe("removed");
  const group = s.api.rows.groups!.find((g) => g.id === zone.groupId)!;
  // Model membership previously confirmed by the account before the last return.
  Object.assign(group, { peers: [device.peerId], peers_count: 1 });
  await s.store.saveZone(member.network, { ...zone, assigned: [device] });
  await s.close(a.id);
  const n = (await s.store.get(a.network))!;
  expect(n.shareable).toBeUndefined();
  await expect(
    s.store.saveZone(n, { ...n.zone!, pending: [device] }),
  ).rejects.toThrow("project_directory_changed");
  s.api.offline = true;
  await s.release(a.id);
  expect((await s.store.get(a.network))?.state).toBe("open");
  s.api.offline = false;
  s.api.lose.add("put:groups");
  s.api.lose.add("delete:records");
  await s.managed.reconcile();
  expect((await s.store.get(a.network))?.state).toBe("closed");
  expect(s.api.rows.records).toEqual([]);
  expect(s.api.rows["dns/zones"]).toEqual([]);
  expect(s.api.rows.policies).toEqual([]);
  expect(s.api.rows.groups).toHaveLength(1);
});

it("reconciles a late device PUT after a matching empty read while another ticket remains", async () => {
  const { s, a, publish } = await directoryScenario();
  await publish();
  const other = await s.reserve(a.network);
  const project = (await s.store.get(a.network))!;
  const device = {
    peerId: "late",
    consumerId: s.seeded.consumerId,
    enrollmentId: randomUUID(),
  };
  const group = s.api.rows.groups!.find((g) => g.id === project.zone!.groupId)!;
  await s.store.saveZone(project, { ...project.zone!, pending: [device] });
  await s.close(a.id);
  await s.release(a.id);
  expect((await s.store.get(a.network))?.state).toBe("open");
  Object.assign(group, { peers: [device.peerId], peers_count: 1 });
  await s.managed.reconcile();
  expect(group.peers).toEqual([]);
  await s.close(other.id);
  await s.release(other.id);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});

it("holds a released member until a late record can be retired by its own identity", async () => {
  const { s, a, publish } = await directoryScenario();
  let record: Record<string, unknown> | undefined;
  s.api.beforeReply = async (kind) => {
    if (kind === "records") {
      record = s.api.rows.records!.pop();
      throw Error("still in flight");
    }
  };
  await expect(publish()).rejects.toThrow();
  expect(record).toBeDefined();
  await s.close(a.id);
  await s.release(a.id);
  expect((await s.store.member(a.id))?.state).not.toBe("detached");
  expect((await s.store.get(a.network))?.state).toBe("open");
  s.api.rows.records!.push(record!);
  await s.managed.reconcile();
  expect(s.api.rows.records).toHaveLength(0);
  expect(s.api.posts.filter((kind) => kind === "records")).toHaveLength(1);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});

it("does not pin the project transport for an unsupported multi-namespace recipe", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const before = await s.store.member(a.id);
  await expect(s.managed.endpoint(a.id, s.nodeId, "group")).rejects.toThrow(
    "managed_endpoint_group_unsupported",
  );
  expect(await s.store.member(a.id)).toEqual(before);
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  const b = await s.reserve(a.network);
  await s.store.pinRoute(b.id);
  expect(await s.managed.endpoint(a.id, s.nodeId, "group")).toBeUndefined();
});

async function confirmedGuest(
  s: Awaited<ReturnType<typeof endpointScenario>>,
  a: { id: string; allocation: string },
  networkId?: string,
) {
  const base = ownedFixture(
    "vm",
    networkId ? "ubuntu-vm" : "native-vm",
    a.allocation,
  );
  const peerId = networkId ? "ubuntu-peer" : "guest-peer";
  const vm = networkId
    ? {
        ...base,
        details: {
          nativeVmId: base.id,
          guestProject: { ticketId: a.id, networkId },
        },
      }
    : base;
  const enroll = (resource: OwnedResource) =>
    s.managed.guestNetwork(a.id, s.nodeId, resource);
  if (networkId) {
    for (const guestProject of [
      undefined,
      { ticketId: a.id, networkId: "different" },
      { ticketId: "different", networkId },
    ]) {
      await expect(
        enroll({ ...vm, details: { nativeVmId: vm.id, guestProject } }),
      ).rejects.toThrow();
    }
    expect(s.api.rows["setup-keys"]).toHaveLength(0);
  }
  const guest = (await enroll(vm))!;
  expect(guest.setupKey).toBe("ephemeral-only");
  expect(guest.origin).toBe(
    networkId ? "https://ubuntu.invalid" : "https://guest.invalid",
  );
  await expect(enroll({ ...vm, id: "wrong-vm" })).rejects.toThrow();
  await expect(
    enroll({ ...vm, identity: { ...vm.identity, generation: 2 } }),
  ).rejects.toThrow();
  const key = s.api.rows["setup-keys"]![0]!;
  const proof = {
    address: networkId ? "100.82.1.3" : "100.82.1.2",
    publicKey: networkId ? "ubuntu-public-key" : "guest-public-key",
    fqdn: guest.hostname + ".netbird.selfhosted",
  };
  s.api.rows.peers!.push({
    id: peerId,
    name: guest.hostname,
    ip: proof.address,
    dns_label: proof.fqdn,
    connected: true,
    groups: [{ id: (key.auto_groups as string[])[0] }],
  });
  key.used_times = 1;
  await guest.confirm(proof);
  expect((await enroll(vm))?.setupKey).toBeUndefined();
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  const member = await s.store.member(a.id);
  expect(member?.endpoint).toMatchObject({
    workloadId: vm.id,
    guest: "linux",
    keyRemoved: true,
    peerId,
  });
  if (networkId) {
    expect(member?.endpoint?.hyperv).toBe(true);
    await expect(enroll(base)).rejects.toThrow();
  }
  expect(member?.endpoint).not.toHaveProperty("peerContainerId");
  expect(JSON.stringify(member)).not.toContain("ephemeral-only");
  const verify = (value: typeof proof, guestProject?: unknown) =>
    s.managed.attach(
      a.id,
      s.nodeId,
      [
        {
          ...vm,
          details: {
            ...vm.details,
            ...(guestProject === undefined ? {} : { guestProject }),
            projectEndpoint: {
              hostname: guest.hostname,
              origin: guest.origin,
              proof: value,
            },
          },
        },
      ],
      async () => {},
    );
  return { vm, enroll, verify, proof };
}

it("publishes the macOS VM only for its own Tart identity and removes its records on return", async () => {
  const s = await endpointScenario(undefined, true);
  const a = await s.reserve();
  const guestProject = { ticketId: a.id, networkId: a.network };
  const vm = ownedFixture("vm", "mac-vm", a.allocation, {
    guestOs: "macos",
    guestProject,
  });
  const enroll = (resource: OwnedResource) =>
    s.managed.guestNetwork(a.id, s.nodeId, resource);
  await expect(
    enroll({ ...vm, details: { guestOs: "macos" } }),
  ).rejects.toThrow();
  await expect(
    enroll({ ...vm, details: { ...vm.details, nativeVmId: vm.id } }),
  ).rejects.toThrow();
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  const guest = (await enroll(vm))!;
  expect(guest.origin).toBe("https://mac.invalid");
  const key = s.api.rows["setup-keys"]![0]!;
  const proof = {
    address: "100.82.1.4",
    publicKey: "mac-public",
    fqdn: guest.hostname + ".netbird.selfhosted",
  };
  s.api.rows.peers!.push({
    id: "mac-peer",
    name: guest.hostname,
    connected: true,
    ip: proof.address,
    dns_label: proof.fqdn,
    groups: key.auto_groups,
  });
  key.used_times = 1;
  await guest.confirm(proof);
  expect((await enroll(vm))?.setupKey).toBeUndefined();
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  const attach = (guestOs: string) =>
    s.managed.attach(
      a.id,
      s.nodeId,
      [
        {
          ...vm,
          details: {
            guestProject,
            guestOs,
            projectEndpoint: {
              hostname: guest.hostname,
              origin: guest.origin,
              proof,
            },
          },
        },
      ],
      async () => {},
    );
  await expect(attach("linux")).rejects.toThrow("managed_guest_not_confirmed");
  // A fresh receipt still needs a verified publication. Recovery of that same
  // VM must not read or republish the completed directory during an outage.
  s.api.offline = true;
  await expect(attach("macos")).rejects.toThrow("offline");
  s.api.offline = false;
  await attach("macos");
  const publish = vi.spyOn(s.managedGateway.endpoints.directory!, "publish");
  s.api.offline = true;
  await attach("macos");
  expect(publish).not.toHaveBeenCalled();
  s.api.offline = false;
  const endpoint = (await s.store.member(a.id))!.endpoint!;
  expect(endpoint).toMatchObject({
    guest: "macos",
    peerId: "mac-peer",
    workloadId: vm.id,
    keyRemoved: true,
  });
  expect(endpoint.publication?.records).toHaveLength(1);
  expect(s.api.posts.filter((k) => k === "records")).toHaveLength(1);
  await s.close(a.id);
  await s.release(a.id);
  expect(s.api.rows.records).toHaveLength(0);
  expect(s.api.rows.peers).toHaveLength(0);
  expect(s.api.rows["dns/zones"]).toHaveLength(0);
});

it("keeps Tart and Hyper-V receipts distinct in the same project when one ticket returns", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const b = await s.reserve(a.network);
  expect(b.network).toBe(a.network);
  const tart = await confirmedGuest(s, a);
  const hyperv = await confirmedGuest(s, b, b.network);
  const first = { ticketId: a.id, networkId: a.network };
  const second = { ticketId: b.id, networkId: b.network };
  await tart.verify(tart.proof, first);
  await hyperv.verify(hyperv.proof);
  // An otherwise valid peer in the same project cannot sign for its sibling.
  for (const attempt of [
    () => tart.verify(hyperv.proof, first),
    () => hyperv.verify(tart.proof, second),
    () => tart.verify(tart.proof, second),
    () => hyperv.verify(hyperv.proof, first),
  ])
    await expect(attempt()).rejects.toThrow("managed_guest_not_confirmed");
  await s.close(a.id);
  await s.release(a.id);
  await expect(tart.verify(tart.proof, first)).rejects.toThrow();
  await hyperv.verify(hyperv.proof);
  expect(s.api.rows.peers?.map((p) => p.ip)).toEqual([hyperv.proof.address]);
  expect((await s.store.get(b.network))?.state).toBe("open");
  await s.close(b.id);
  await s.release(b.id);
  expect(s.api.rows.peers).toHaveLength(0);
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});

it("checks both frozen VM identities against the live membership before enrollment and handoff", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const binding = { ticketId: a.id, networkId: a.network };
  const conflicts = [
    { ...binding, ticketId: randomUUID() },
    { ...binding, networkId: randomUUID() },
    null,
  ];
  for (const guestProject of conflicts) {
    const vm = ownedFixture("vm", "native-vm", a.allocation, { guestProject });
    await expect(s.managed.guestNetwork(a.id, s.nodeId, vm)).rejects.toThrow(
      "managed_guest_identity_changed",
    );
  }
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  const { verify, proof } = await confirmedGuest(s, a);
  for (const guestProject of conflicts)
    await expect(verify(proof, guestProject)).rejects.toThrow(
      "managed_guest_not_confirmed",
    );
  await verify(proof, binding);
  await verify(proof); // Existing receipts without the optional hint.
});

it("does not grant a Docker endpoint the guest recovery window or resume a revoked guest", async () => {
  const { s, a, publish } = await directoryScenario(true);
  await publish();
  const b = await s.reserve(a.network);
  const { verify, proof } = await confirmedGuest(s, b);
  await verify(proof);
  // Advance only the persisted states inspected by the two recovery paths.
  const now = Date.now();
  for (const { id } of [a, b]) {
    await s.storage.run(
      "UPDATE leases SET state='active',claim_by_ms=?,expires_at_ms=?,renew_until_ms=? WHERE ticket_id=?",
      [now + 60000, now + 120000, now + 120000, id],
    );
    await s.storage.run(
      "UPDATE tickets SET phase='ready', ready_at_ms=? WHERE id=?",
      [now, id],
    );
    await s.storage.run(
      "UPDATE allocations SET observed_state='unknown' WHERE ticket_id=?",
      [id],
    );
  }
  const check = async (id: string) =>
    s.store.assertEndpointActive((await s.store.member(id))!);
  await check(b.id);
  await expect(check(a.id)).rejects.toThrow("endpoint_no_longer_active");
  await s.storage.run(
    "UPDATE allocations SET observed_state='running' WHERE ticket_id=?",
    [a.id],
  );
  await expect(check(a.id)).rejects.toThrow("endpoint_no_longer_active");
  await s.storage.run("UPDATE leases SET claimed_at_ms=? WHERE ticket_id=?", [
    now,
    a.id,
  ]);
  await check(a.id);
  await s.storage.run("UPDATE leases SET claim_by_ms=? WHERE ticket_id=?", [
    now - 1,
    b.id,
  ]);
  await expect(check(b.id)).rejects.toThrow("endpoint_no_longer_active");
  await s.storage.run(
    "UPDATE leases SET claimed_at_ms=?,state='revoking' WHERE ticket_id=?",
    [now, b.id],
  );
  await expect(check(b.id)).rejects.toThrow("endpoint_no_longer_active");
  await check(a.id);
});

it.each(["guest", "containers"] as const)(
  "keeps the other peer active when the %s return first in a mixed project",
  async (first) => {
    const { s, a, publish } = await directoryScenario(true);
    await publish();
    const b = await s.reserve(a.network);
    const { verify, proof } = await confirmedGuest(s, b);
    await verify(proof);
    expect(s.api.rows.peers).toHaveLength(2);
    expect(s.api.rows.records).toHaveLength(1);
    expect(s.api.rows["setup-keys"]).toHaveLength(0);
    const [returned, live] =
      first === "guest" ? ([b, a] as const) : ([a, b] as const);
    await s.close(returned.id);
    await s.release(returned.id);
    expect((await s.store.get(a.network))?.state).toBe("open");
    expect((await s.store.member(live.id))?.endpoint?.peerId).toBe(
      s.api.rows.peers![0]?.id,
    );
    expect(s.api.rows.peers).toHaveLength(1);
    expect(s.api.rows.records).toHaveLength(first === "guest" ? 1 : 0);
    if (first === "guest") await publish();
    else await verify(proof);
    await s.close(live.id);
    await s.release(live.id);
    expect((await s.store.get(a.network))?.state).toBe("closed");
    for (const kind of [
      "peers",
      "records",
      "dns/zones",
      "policies",
      "setup-keys",
    ])
      expect(s.api.rows[kind]).toHaveLength(0);
  },
);

it.each(["tart", "hyperv"] as const)(
  "binds a %s guest to its original VM and allocation and retires the actual peer without a container or route",
  async (provider) => {
    const s = await endpointScenario();
    const a = await s.reserve();
    const owner = s.seeded.consumerId;
    const offered = await s.managed.select(owner, {
      mode: "join",
      networkId: a.network,
    });
    expect(offered?.guestNodeIds).toEqual([s.nodeId]);
    expect(offered?.hypervGuestNodeIds).toEqual([s.nodeId]);
    expect(
      (
        await s.managed.select(owner, {
          mode: "new",
          name: "legacy",
          lifetime: "persistent",
        })
      )?.guestNodeIds,
    ).toBeUndefined();
    const { vm, enroll, verify, proof } = await confirmedGuest(
      s,
      a,
      provider === "hyperv" ? a.network : undefined,
    );
    await verify(proof);
    await expect(
      verify({ ...proof, publicKey: "substituted" }),
    ).rejects.toThrow();
    await s.close(a.id);
    await expect(verify(proof)).rejects.toThrow();
    await expect(enroll(vm)).rejects.toThrow();
    await s.release(a.id);
    await s.managed.reconcile();
    expect(s.api.rows.peers).toHaveLength(0);
    expect((await s.store.get(a.network))?.state).toBe("closed");
  },
);

it("pins endpoint mode, verifies the project and peer, and closes only after the final member", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  expect(await s.managed.endpointMember(a.id)).toBe(true);
  const b = await s.reserve(a.network);
  await expect(s.store.beginAttach(b.id, "172.29.88.11")).rejects.toThrow();
  s.api.lose.add("groups");
  s.api.lose.add("policies");
  expect(await endpoint.enroll("workload", a.allocation, 1)).toBe(
    "ephemeral-only",
  );
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow();
  const key = s.api.rows["setup-keys"]![0]!;
  expect(key).toMatchObject({
    type: "one-off",
    usage_limit: 1,
    ephemeral: true,
  });
  const proof = {
    peerContainerId: "peer",
    address: "100.80.2.3",
    publicKey: "public",
    fqdn: endpoint.hostname + ".netbird.selfhosted",
  };
  const peer = {
    id: "issued",
    name: endpoint.hostname,
    ip: proof.address,
    dns_label: proof.fqdn,
    connected: true,
    groups: [{ id: (key.auto_groups as string[])[0] }],
  };
  s.api.rows.peers!.push(peer);
  key.used_times = 1;
  peer.groups.push({ id: "other" });
  await expect(endpoint.confirm(proof)).rejects.toThrow(
    "unexpected_membership",
  );
  peer.groups.pop();
  s.api.rows.peers!.push({ ...peer, id: "unowned", name: "foreign" });
  await expect(endpoint.confirm(proof)).rejects.toThrow(
    "unexpected_membership",
  );
  s.api.rows.peers!.pop();
  await expect(
    endpoint.confirm({ ...proof, address: "100.80.2.4" }),
  ).rejects.toThrow();
  s.api.lose.add("delete:setup-keys");
  await endpoint.confirm(proof);
  await endpoint.confirm(proof);
  await expect(
    endpoint.confirm({ ...proof, publicKey: "other" }),
  ).rejects.toThrow();
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  expect(JSON.stringify(await s.store.member(a.id))).not.toContain(
    "ephemeral-only",
  );
  await expect(
    s.managed.attach(a.id, s.nodeId, [], async () => {}),
  ).rejects.toThrow();
  const workload = ownedFixture("container", "workload", a.allocation);
  await expect(
    s.managed.attach(a.id, s.nodeId, [workload], async () => {}),
  ).rejects.toThrow("managed_endpoint_not_confirmed");
  const attach = (projectPeerId: string) =>
    s.managed.attach(
      a.id,
      s.nodeId,
      [{ ...workload, details: { projectPeerId } }],
      async () => {},
    );
  await expect(attach("replaced")).rejects.toThrow(
    "managed_endpoint_not_confirmed",
  );
  await attach(proof.peerContainerId);
  await s.close(a.id);
  await s.release(a.id);
  expect(s.api.rows.peers).toHaveLength(0);
  expect(s.api.rows.policies).toHaveLength(1);
  await s.close(b.id);
  await s.release(b.id);
  await s.managed.reconcile();
  expect(s.api.rows.policies).toHaveLength(0);
  expect(s.api.rows.groups).toHaveLength(1);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});
it("recovers an unacknowledged one-off key without issuing a second one", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  s.api.lose.add("setup-keys");
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow(
    "key_unavailable",
  );
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow();
  await s.close(a.id);
  await s.release(a.id);
  await s.managed.reconcile();
  expect(s.api.posts).toEqual(["groups", "policies", "setup-keys"]);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});
it("does not permit an endpoint on a network already bound to native routes", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  await s.store.beginAttach(a.id, "172.29.88.10");
  const b = await s.reserve(a.network);
  expect(await s.managed.endpoint(b.id, s.nodeId)).toBeUndefined();
  expect((await s.store.get(a.network))?.transport).toBe("route");
  expect(s.api.posts).toEqual([]);
});
it("blocks an additive All policy before issuing any enrollment credential", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  s.api.rows.policies!.push({
    id: "wider",
    enabled: true,
    rules: [
      {
        enabled: true,
        action: "accept",
        sources: [{ id: "all" }],
        destinations: [{ id: "all" }],
      },
    ],
  });
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow(
    "broad_policy",
  );
  expect(s.api.posts).toEqual([]);
  await s.close(a.id);
  await s.release(a.id);
  await s.managed.reconcile();
  expect((await s.store.get(a.network))?.state).toBe("closed");
  expect(s.api.rows.policies).toHaveLength(1);
});

it("records and retires a setup key whose response raced cancellation", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  s.api.beforeReply = async (kind) => {
    if (kind === "setup-keys") await s.close(a.id);
  };
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow();
  expect((await s.store.member(a.id))?.endpoint?.keyId).toBeDefined();
  expect(s.api.rows["setup-keys"]).toHaveLength(1);
  await s.release(a.id);
  await s.managed.reconcile();
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  expect(s.api.rows.policies).toHaveLength(0);
  expect(s.api.rows.groups).toHaveLength(1);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});

it("does not bind a peer or remove a foreign group on a name collision", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  s.api.rows.groups!.push({
    name: "hitchlet-" + a.network,
    id: "foreign",
    peers_count: 0,
    resources_count: 0,
  });
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow(
    "unowned_resource",
  );
  expect(s.api.posts).toEqual([]);
  await s.close(a.id);
  await s.release(a.id);
  await s.managed.reconcile();
  expect(s.api.rows.groups).toHaveLength(2);
  expect((await s.store.get(a.network))?.state).toBe("closed");
});

it("a competing application cannot publish a native route while an endpoint is being claimed", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const b = await s.reserve(a.network);
  const results = await Promise.allSettled([
    s.managed.endpoint(a.id, s.nodeId),
    s.store.beginAttach(b.id, "172.29.88.10"),
  ]);
  expect(
    results.filter((r) => r.status === "fulfilled" && r.value !== undefined),
  ).toHaveLength(
    (await s.store.get(a.network))?.transport === "endpoint" ? 1 : 0,
  );
  const network = await s.store.get(a.network);
  const active = await s.store.member(a.id);
  const other = await s.store.member(b.id);
  if (network?.transport === "endpoint") {
    expect(active?.endpoint).toBeDefined();
    expect(other?.state).toBe("reserved");
  } else {
    expect(network?.transport).toBe("route");
    expect(active?.endpoint).toBeUndefined();
    expect(other?.state).toBe("attaching");
  }
});

it("pins a bridge before startup and rejects bridge access to a peer project", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  expect(await s.managed.bridgeIngress(a.id, s.nodeId)).toBeUndefined();
  expect((await s.store.get(a.network))?.transport).toBe("route");
  expect(await s.managed.endpoint(a.id, s.nodeId)).toBeUndefined();
  const b = await s.reserve();
  await s.managed.endpoint(b.id, s.nodeId);
  await expect(s.managed.bridgeIngress(b.id, s.nodeId)).rejects.toThrow(
    "transport_changed",
  );
});

it("never withdraws live members and converges released endpoints after an outage", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  await endpoint.enroll("workload", a.allocation, 1);
  await s.close(a.id);
  await expect(s.managed.detach(a.id)).rejects.toThrow("still_in_use");
  await s.managed.reconcile();
  expect(s.api.rows["setup-keys"]).toHaveLength(1);
  s.api.offline = true;
  await s.release(a.id);
  expect(await s.store.releasedEndpoints()).toEqual([a.id]);
  expect((await s.store.get(a.network))?.state).toBe("open");
  s.api.offline = false;
  await s.managed.reconcile();
  expect(await s.store.releasedEndpoints()).toEqual([]);
  expect((await s.store.get(a.network))?.state).toBe("closed");
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
});

it.each(["groups", "policies", "setup-keys"])(
  "does not retain unresolved intent for an explicit %s refusal",
  async (kind) => {
    const s = await endpointScenario();
    const a = await s.reserve();
    const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
    s.api.reject = { kind, status: 403 };
    await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow(
      "netbird_api_403",
    );
    await s.close(a.id);
    await s.release(a.id);
    expect((await s.store.get(a.network))?.state).toBe("closed");
    expect(s.api.rows.groups).toHaveLength(1);
    expect(s.api.rows.policies).toHaveLength(0);
  },
);

it("holds an unknown creation until a late key is actually observed and withdrawn", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  const endpoint = (await s.managed.endpoint(a.id, s.nodeId))!;
  s.api.reject = { kind: "setup-keys", status: 503 };
  await expect(endpoint.enroll("workload", a.allocation, 1)).rejects.toThrow(
    "key_unknown",
  );
  await s.close(a.id);
  await s.release(a.id);
  await s.managed.reconcile();
  expect(await s.store.releasedEndpoints()).toEqual([a.id]);
  const group = (await s.store.get(a.network))!.projectGroupId;
  s.api.rows["setup-keys"]!.push({
    id: "late",
    name: endpoint.hostname,
    type: "one-off",
    auto_groups: [group],
    usage_limit: 1,
    ephemeral: true,
  });
  await s.managed.reconcile();
  expect(await s.store.releasedEndpoints()).toEqual([]);
  expect((await s.store.get(a.network))?.state).toBe("closed");
  expect(s.api.rows["setup-keys"]).toHaveLength(0);
  expect(s.api.posts.filter((k) => k === "setup-keys")).toHaveLength(1);
});

const udpPool = {
  remoteIpv4: "192.0.2.3",
  bindIpv4: "192.0.2.2",
  port: 51945,
  portEnd: 51946,
};

it("reserves UDP across projects and replays the same port even after a lower port is freed", async () => {
  const s = await endpointScenario();
  Object.assign(s.config, { isolated: udpPool });
  const tickets = [await s.reserve(), await s.reserve()];
  expect(tickets[0]!.network).not.toBe(tickets[1]!.network);
  const claim = (t: { id: string }) => s.managed.endpoint(t.id, s.nodeId);
  const endpoints = await Promise.all(tickets.map(claim));
  const ports = endpoints.map((e) => e!.isolated!.port);
  expect([...ports].sort()).toEqual([51945, 51946]);
  const low = tickets[ports.indexOf(51945)]!;
  const high = tickets[ports.indexOf(51946)]!;
  const highBinding = {
    bindIpv4: udpPool.bindIpv4,
    remoteIpv4: udpPool.remoteIpv4,
    port: 51946,
    remotePort: 51945,
    remotePortEnd: 51946,
  };
  expect((await claim(high))!.isolated).toEqual(highBinding);
  expect((await s.store.member(high.id))!.endpoint!.isolated).toEqual(
    highBinding,
  );
  await s.close(low.id);
  await s.release(low.id);
  expect((await s.store.member(low.id))!.state).toBe("detached");
  expect((await claim(high))!.isolated).toEqual(highBinding);
  // A different in-range port still cannot authorize an outstanding provider.
  await s.storage.run(
    "UPDATE managed_network_members SET endpoint_json=json_set(endpoint_json,'$.isolated.port',51945) WHERE ticket_id=?",
    [high.id],
  );
  await expect(
    endpoints[ports.indexOf(51946)]!.assertCurrent!(),
  ).rejects.toThrow("identity_changed");
  await s.storage.run(
    "UPDATE managed_network_members SET endpoint_json=json_set(endpoint_json,'$.isolated.port',51946) WHERE ticket_id=?",
    [high.id],
  );
  Object.assign(s.config, { isolated: { ...udpPool, remotePort: 51946 } });
  await expect(claim(high)).rejects.toThrow("identity_changed");
  Object.assign(s.config, {
    isolated: { ...udpPool, portEnd: 51945, remotePortEnd: 51946 },
  });
  await expect(claim(high)).rejects.toThrow("identity_changed");
});

it("rolls back a full UDP pool and holds fixed ports through failed cleanup", async () => {
  const s = await endpointScenario();
  const claim = (t: { id: string }) => s.managed.endpoint(t.id, s.nodeId);
  const low = await s.reserve();
  Object.assign(s.config, { isolated: { ...udpPool, portEnd: undefined } });
  await claim(low);
  // Simulate a U2.7 fixed binding with implicit, same-port remote policy.
  await s.storage.run(
    "UPDATE managed_network_members SET endpoint_json=json_remove(endpoint_json,'$.isolated.remotePort','$.isolated.remotePortEnd') WHERE ticket_id=?",
    [low.id],
  );
  const endpoint = (await claim(low))!;
  Object.assign(s.config, { isolated: { ...udpPool, portEnd: udpPool.port } });
  const next = await s.reserve();
  await expect(claim(next)).rejects.toMatchObject({
    code: "STORAGE_CAS_FAILED",
  });
  expect((await s.store.get(next.network))!.transport).toBeUndefined();
  expect((await s.store.member(next.id))!.state).toBe("reserved");
  await endpoint.enroll("workload", low.allocation, 1);
  await s.close(low.id);
  await expect(claim(next)).rejects.toThrow();
  s.api.offline = true;
  await s.release(low.id);
  expect(await s.store.releasedEndpoints()).toContain(low.id);
  await expect(claim(next)).rejects.toThrow();
  s.api.offline = false;
  await s.managed.reconcile();
  expect((await s.store.member(low.id))!.state).toBe("detached");
  expect((await claim(next))!.isolated!.port).toBe(51945);
});

it("keeps unbound ports private and freezes an asymmetric destination interval", async () => {
  const s = await endpointScenario();
  const isolated = {
    remoteIpv4: udpPool.remoteIpv4,
    port: 51945,
    remotePort: 53100,
    remotePortEnd: 53102,
  };
  Object.assign(s.config, { isolated });
  const a = await s.reserve();
  const b = await s.reserve();
  for (const ticket of [a, b])
    expect((await s.managed.endpoint(ticket.id, s.nodeId))!.isolated).toEqual(
      isolated,
    );
});

it("rejects inverted or out-of-range UDP policies before claiming an endpoint", async () => {
  const s = await endpointScenario();
  const a = await s.reserve();
  for (const invalid of [
    { portEnd: 51944 },
    { remotePort: 51947 },
    { remotePortEnd: 51944 },
    { port: 1023 },
    { remotePortEnd: 65536 },
  ]) {
    Object.assign(s.config, { isolated: { ...udpPool, ...invalid } });
    await expect(s.managed.endpoint(a.id, s.nodeId)).rejects.toThrow();
    expect((await s.store.member(a.id))!.endpoint).toBeUndefined();
  }
});

it("keeps each frozen exit on its original ticket across gateway configuration changes", async () => {
  const east = {
    routeId: "route",
    peerId: "east1",
    groupId: "distribution",
    ip: "100.71.6.5",
  };
  const s = await endpointScenario({ east });
  const consumer = s.seeded.consumerId;
  const select = () =>
    s.managed.select(consumer, {
      mode: "new",
      name: "ephemeral",
      lifetime: "while_in_use",
    });
  expect((await select())?.exits).toBeUndefined();
  Object.assign(s.config, { isolated: udpPool });
  const available = (await select())?.exits?.east;
  expect(available?.nodeIds).toEqual([s.nodeId]);
  expect(available?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(
    (
      await s.managed.select(consumer, {
        mode: "new",
        name: "persistent",
        lifetime: "persistent",
      })
    )?.exits,
  ).toBeUndefined();
  const a = await s.reserve();
  const b = await s.reserve(a.network);
  // The simulator cannot issue Docker exit tickets. Supply just its missing
  // admission result and keep the real, immutable ticket and endpoint ledger.
  const readMember = s.store.member.bind(s.store);
  s.store.member = async (id) => {
    const member = await readMember(id);
    return id === a.id && member
      ? {
          ...member,
          exit: { name: "east", fingerprint: available!.fingerprint },
        }
      : member;
  };
  await expect(s.managed.bridgeIngress(a.id, s.nodeId)).rejects.toThrow(
    "managed_network_transport_changed",
  );
  const first = await s.managed.endpoint(a.id, s.nodeId);
  expect(first?.exit).toEqual({ name: "east", address: east.ip });
  expect((await s.store.member(a.id))?.endpoint?.exit).toEqual({
    ...east,
    name: "east",
  });
  expect((await s.managed.endpoint(b.id, s.nodeId))?.exit).toBeUndefined();
  expect((await s.managed.endpoint(a.id, s.nodeId))?.exit).toEqual(first?.exit);
  const current = (await s.store.member(a.id))!;
  const rebound = new NetBirdNetworkGateway(
    {
      gatewayId: current.network.access.gatewayId,
      managementOrigin: "https://fixture.invalid",
      tokenFile: "unused",
      routingPeerId: "routing",
      consumers: s.consumers,
      nodes: { [s.nodeId]: ["172.29.88.0/24"] },
      dockerEndpoints: { [s.nodeId]: s.config },
      projectExits: { east: { ...east, peerId: "different" } },
    },
    async () => "fixture",
    s.store.claimEffect.bind(s.store),
    s.api.fetch,
  );
  const reloaded = new ManagedNetworks(s.store, rebound);
  await expect(reloaded.endpoint(a.id, s.nodeId)).rejects.toThrow(
    "managed_exit_changed",
  );
  expect((await s.store.member(a.id))?.endpoint?.exit?.peerId).toBe("east1");
  expect((await reloaded.endpoint(b.id, s.nodeId))?.exit).toBeUndefined();
  expect(s.api.posts).toEqual([]);
});

it("keeps ordinary SSH requests out of an incompatible automatic project", async () => {
  const s = await scenario();
  vi.spyOn(s.gateway.endpoints, "dockerNodes").mockReturnValue([s.nodeId]);
  for (const request of [
    linux,
    {
      networkProfileId: s.seeded.networkProfileId,
      image: { versionId: s.seeded.imageVersionId },
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    },
  ]) {
    const preview = await s.request(
      s.consumer,
      "POST",
      "/v1/catalog/preview",
      request,
    );
    expect(preview.json().eligibleNodeIds).toEqual([s.nodeId]);
    const { ticket } = await s.client.tickets.acquire(request);
    expect(await s.store.member(ticket.id)).toBeUndefined();
    const explicit = await s.request(s.consumer, "POST", "/v1/tickets", {
      ...request,
      network: { mode: "new", name: "Pair", lifetime: "while_in_use" },
    });
    expect(explicit.body).toContain("environment_unsupported");
  }
  expect(await s.store.list(s.seeded.consumerId)).toEqual([]);
  expect(s.api.posts).toEqual([]);
});

it("reports the authorized default independently of display order without leaking profile policy", async () => {
  const s = await scenario();
  const { profile } = await additionalProfile(s);
  await s.storage.run(
    "UPDATE network_profiles SET name='A new profile' WHERE id=?",
    [profile],
  );
  const legacy = (
    await s.request(s.peer, "GET", "/v1/catalog?include=deviceAccess")
  ).json();
  expect(legacy).not.toHaveProperty("defaultNetworkProfileId");
  expect(legacy.networks[0]).not.toHaveProperty("project");
  const catalog = (
    await s.request(s.peer, "GET", "/v1/catalog?projectCapabilities=true")
  ).json();
  expect(catalog.networks[0].id).toBe(profile);
  expect(catalog.defaultNetworkProfileId).toBe(s.seeded.networkProfileId);
  expect(catalog.networks[0].project).toEqual({
    services: false,
    linuxVm: false,
    designatedExit: false,
  });
  expect(JSON.stringify(catalog)).not.toMatch(
    /defaultOrder|allowedEgress|ipv6|policy_json|endpointNodeIds|routeNodeIds/,
  );
  const own = await s.client.catalog();
  expect(own.defaultNetworkProfileId).toBe(s.seeded.networkProfileId);
  expect(own.networks.map((network) => network.id)).toEqual([
    s.seeded.networkProfileId,
  ]);
});

it("honors the reserved transport after the gateway configuration changes", async () => {
  const s = await scenario();
  const { ticket } = await s.client.tickets.acquire(linux);
  await s.service.reserveNext();
  const configuration = vi.spyOn(s.gateway.endpoints, "configuration");
  expect((await s.store.member(ticket.id))?.plannedTransport).toBe("route");
  expect(await s.managedNetworks.endpoint(ticket.id, s.nodeId)).toBeUndefined();
  expect(configuration).not.toHaveBeenCalled();
  // The accepted contract is immutable. Supply the read projection of another
  // previously admitted endpoint ticket after losing its gateway.
  const member = (await s.store.member(ticket.id))!;
  vi.spyOn(s.store, "member").mockResolvedValueOnce({
    ...member,
    plannedTransport: "endpoint",
  });
  await expect(s.managedNetworks.endpoint(ticket.id, s.nodeId)).rejects.toThrow(
    "managed_endpoint_unavailable",
  );
  expect(s.api.posts).toEqual([]);
});

it("rechecks a racing transport commitment before scheduling and inside the allocation transaction", async () => {
  const s = await scenario();
  const { projectTransportGuard, projectTransport } = await import(
    "@hitchlet/sqlite/managed-networks"
  );
  const first = (await s.client.tickets.acquire(linux)).ticket.id;
  const networkId = (await s.store.member(first))!.network.id;
  const second = (
    await s.client.tickets.acquire({
      ...linux,
      network: { mode: "join", networkId },
    })
  ).ticket.id;
  await s.service.reserveNext();
  const { ticket_id: allocated } = (await s.storage.get<{ ticket_id: string }>(
    "SELECT ticket_id FROM allocations WHERE ticket_id IN (?,?)",
    [first, second],
  ))!;
  const queued = allocated === first ? second : first;
  expect(await projectTransport(s.storage, networkId)).toBe("route");
  const stale = projectTransportGuard(queued, s.nodeId);
  await s.storage.batchTransaction(stale);
  // Inject a competing endpoint claim before the queued route request can commit.
  await s.storage.run(
    "UPDATE tickets SET phase='provisioning' WHERE id=? AND phase='reserved'",
    [allocated],
  );
  await s.store.beginEndpoint(allocated, s.nodeId, "https://fixture.invalid", {
    hostname: "test",
    origin: "https://fixture.invalid",
    image: "fixture",
    launcherSha256: "a".repeat(64),
  });
  expect(await projectTransport(s.storage, networkId)).toBe("endpoint");
  await expect(s.storage.batchTransaction(stale)).rejects.toThrow();
  await s.service.reserveNext();
  expect(
    await s.storage.get("SELECT id FROM allocations WHERE ticket_id=?", [
      queued,
    ]),
  ).toBeUndefined();
  expect((await s.store.member(queued))?.state).toBe("reserved");
  expect(s.api.posts).toEqual([]);
});

it.each([
  ["dns/zones", "zoneId"],
  ["dns/nameservers", "nameserverId"],
  ["policies", "policyId"],
  ["groups", "groupId"],
] as const)(
  "remembers late directory %s across a lost DELETE and unavailable readback",
  async (kind, field) => {
    const { s, a, publish } = await directoryScenario(
      false,
      kind === "dns/nameservers" ? projectDns : undefined,
    );
    let late: Record<string, unknown> | undefined;
    s.api.beforeReply = async (created) => {
      if (created === kind) {
        late = s.api.rows[kind]!.pop();
        throw Error("still in flight");
      }
    };
    await expect(publish()).rejects.toThrow();
    expect(late?.id).toBeTruthy();
    await s.close(a.id);
    await s.release(a.id);
    const pending = (await s.store.get(a.network))!;
    expect(pending.state).toBe("closing");
    expect(pending.zone?.[field]).toBeUndefined();
    s.api.rows[kind]!.push(late!);
    // Disconnect after the provider committed the DELETE, before the first readback.
    const disconnect = vi
      .spyOn(s.api.lose, "delete")
      .mockImplementation((key) => {
        if (key !== "delete:" + kind) return false;
        s.api.offline = true;
        return true;
      });
    await s.managed.reconcile();
    disconnect.mockRestore();
    expect(s.api.offline).toBe(true);
    expect(s.api.rows[kind]!.some((r) => r.id === late!.id)).toBe(false);
    const interrupted = (await s.store.get(a.network))!;
    expect(interrupted.state).toBe("closing");
    expect(interrupted.zone?.[field]).toBe(late!.id);
    s.api.offline = false;
    await s.managed.reconcile();
    expect((await s.store.get(a.network))?.state).toBe("closed");
    expect(s.api.rows["dns/zones"]).toHaveLength(0);
    expect(s.api.rows["dns/nameservers"]).toHaveLength(0);
    expect(s.api.rows.policies).toHaveLength(0);
    expect(s.api.rows.groups).toHaveLength(1);
  },
);

// Only the scheduling facts are synthetic. Admission, queue order, allocation and
// network membership all use the Controller and the temporary SQLite ledger.
async function dualDockerNode(
  s: Awaited<ReturnType<typeof scenario>>,
  id: string,
) {
  const runtime = randomUUID(),
    connection = randomUUID(),
    revision = randomUUID();
  const now = Date.now();
  const { storage } = s;
  await storage.run(
    "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms,engine_storage_json) VALUES(?,'docker','docker_engine',?,?,?)",
    [
      runtime,
      id,
      now,
      JSON.stringify({
        kind: "local",
        path: "/var/lib/docker",
        revisionId: randomUUID(),
      }),
    ],
  );
  await storage.run(
    "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id) VALUES(?,'docker',?)",
    [connection, runtime],
  );
  await storage.run(
    "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'fixture','dual',?,?,?,?)",
    [
      revision,
      connection,
      runtime,
      now,
      JSON.stringify({ dockerVersion: "29.1.3", transport: "ssh" }),
      now,
    ],
  );
  await storage.run(
    "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
    [revision, connection],
  );
  const fingerprint = "b".repeat(64);
  const attestation = {
    offline: false,
    connectionRevisionId: revision,
    providerVersion: "Docker/29.1.3",
    architecture: "amd64",
    engineId: id,
    capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 12000 },
    capabilityFingerprint: fingerprint,
    manualReport: {
      sha256: fingerprint,
      scopes: Object.fromEntries(
        DOCKER_FILTERED_SCOPES.map((name) => [name, { status: "passed" }]),
      ),
    },
  };
  await storage.run(
    `INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,config_json,observed_at_ms)
    SELECT ?,machine_id,'Dual',backend_kind,?,?,pool_id,admission,observed_health,json_patch(capabilities_json,?),json_object('executionMode','docker'),observed_at_ms FROM nodes WHERE id=?`,
    [id, connection, runtime, JSON.stringify(attestation), s.nodeId],
  );
  await storage.run(
    "UPDATE consumers SET authorization_json=json_insert(authorization_json,'$.nodeIds[#]',?) WHERE id=?",
    [id, s.seeded.consumerId],
  );
  const versionId = randomUUID();
  await storage.run(
    "INSERT INTO image_versions(id,image_id,version,status,manifest_json,created_at_ms,published_at_ms) VALUES(?,?,'2','published','{}',?,?)",
    [versionId, s.seeded.imageId, now, now],
  );
  await storage.run(
    `INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms)
    VALUES(?,?,'docker','container','amd64','linux','fixture:dual',?,1,1,0,?,?,?)`,
    [
      randomUUID(),
      versionId,
      "sha256:" + fingerprint,
      JSON.stringify({
        bootstrap: {
          mechanism: "hitchlet-container-entrypoint-v1",
          contractVersion: "1",
          identityReset: true,
        },
      }),
      JSON.stringify({
        accessProtocols: [],
        ports: [],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "none",
        readiness: "container-running",
      }),
      now,
    ],
  );
  return {
    kind: "container" as const,
    image: { versionId },
    access: { protocol: "none" as const },
    networkProfileId: s.seeded.networkProfileId,
    allowedNodeIds: [id] as const,
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
  };
}

it("prefers an endpoint on the dual-capability node for a new project", async () => {
  const dual = randomUUID();
  const s = await scenario(true, true, false, false, dual);
  const request = await dualDockerNode(s, dual);
  const { ticket } = await s.client.tickets.acquire(request);
  await s.service.reserveNext();
  const saved = await s.storage.get<{
    phase: string;
    scheduling_reason_json: string;
  }>("SELECT phase,scheduling_reason_json FROM tickets WHERE id=?", [
    ticket.id,
  ]);
  expect(saved?.phase, saved?.scheduling_reason_json).toBe("reserved");
  expect((await s.store.member(ticket.id))?.plannedTransport).toBe("endpoint");
  expect(s.api.posts).toEqual([]);
});

async function queueDualJoin(timing: "before" | "after") {
  const dual = randomUUID();
  const s = await scenario(true, true, false, false, dual);
  const request = await dualDockerNode(s, dual);
  const first = (
    await s.client.tickets.acquire({
      ...linux,
      placement: { engineId: s.nodeId },
    })
  ).ticket.id;
  const networkId = (await s.store.member(first))!.network.id;
  const reserveFirst = async () => {
    await s.service.reserveNext();
    expect((await s.store.member(first))?.plannedTransport).toBe("route");
    expect(
      await s.storage.get("SELECT phase FROM tickets WHERE id=?", [first]),
    ).toEqual({ phase: "reserved" });
  };
  if (timing === "after") await reserveFirst();
  const second = (
    await s.client.tickets.acquire({
      ...request,
      network: { mode: "join", networkId },
    })
  ).ticket.id;
  if (timing === "before") await reserveFirst();
  return { s, dual, first, second, networkId };
}

it.each(["before", "after"] as const)(
  "reserves the dual-capability node for a join %s the first route allocation, before Worker startup",
  async (timing) => {
    const { s, dual, first, second, networkId } = await queueDualJoin(timing);
    await s.service.reserveNext();
    const scheduled = await s.storage.get<{
      node_id: string | null;
      scheduling_reason_json: string;
    }>(
      "SELECT a.node_id,t.scheduling_reason_json FROM tickets t LEFT JOIN allocations a ON a.ticket_id=t.id WHERE t.id=?",
      [second],
    );
    expect(scheduled?.node_id, scheduled?.scheduling_reason_json).toBe(dual);
    expect(await s.store.member(second)).toMatchObject({
      network: { id: networkId },
      plannedTransport: "route",
    });
    expect((await s.close(first)).statusCode).toBe(202);
    expect((await s.store.member(second))?.plannedTransport).toBe("route");
    const endpoint = vi.spyOn(s.gateway.endpoints, "configuration");
    expect(await s.managedNetworks.endpoint(second, dual)).toBeUndefined();
    expect(endpoint).not.toHaveBeenCalled();
    expect(s.api.posts).toEqual([]);
  },
);

it("rejects a stale route for the dual-capability node if the only route allocation leaves before commit", async () => {
  const { projectTransport, projectTransportGuard } = await import(
    "@hitchlet/sqlite/managed-networks"
  );
  const { s, dual, first, second, networkId } = await queueDualJoin("before");
  expect(await projectTransport(s.storage, networkId)).toBe("route");
  const stale = projectTransportGuard(second, dual, "route");
  expect((await s.close(first)).statusCode).toBe(202);
  expect(await projectTransport(s.storage, networkId)).toBeUndefined();
  await expect(s.storage.batchTransaction(stale)).rejects.toThrow();
  expect((await s.store.get(networkId))?.transport).toBeUndefined();
  await s.service.reserveNext();
  expect((await s.store.member(second))?.plannedTransport).toBe("endpoint");
  expect(s.api.posts).toEqual([]);
});

it("advertises authorized macOS VM projects and services only to capable catalog clients", async () => {
  const s = await scenario();
  const guest = randomUUID(),
    runtime = randomUUID(),
    connection = randomUUID();
  await s.storage.run(
    "UPDATE machines SET architecture='arm64',host_os='macos' WHERE id=(SELECT machine_id FROM nodes WHERE id=?)",
    [s.nodeId],
  );
  await s.storage.run(
    "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,'tart','tart_host',?,?)",
    [runtime, runtime, Date.now()],
  );
  await s.storage.run(
    "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id) VALUES(?,'tart',?)",
    [connection, runtime],
  );
  await s.storage.run(
    "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,config_json) SELECT ?,machine_id,'Guest','tart',?,?,pool_id,'enabled',? FROM nodes WHERE id=?",
    [
      guest,
      connection,
      runtime,
      JSON.stringify({ executionMode: "tart" }),
      s.nodeId,
    ],
  );
  vi.spyOn(s.gateway.endpoints, "macosGuestOrigins").mockReturnValue({
    [s.nodeId]: "https://other.invalid",
    [guest]: "https://guest.invalid",
  });
  await s.storage.run(
    "UPDATE consumers SET authorization_json=json_insert(authorization_json,'$.nodeIds[#]',?) WHERE id=?",
    [guest, s.seeded.consumerId],
  );
  expect(await s.client.catalog()).not.toHaveProperty("macosVmNetworkNodes");
  await s.storage.run(
    `INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms)
    VALUES(?,?,'tart','vm','arm64','macos','fixture:macos',?,1,1,0,?,?)`,
    [
      randomUUID(),
      s.seeded.imageVersionId,
      "sha256:" + "b".repeat(64),
      JSON.stringify({ accessProtocols: ["ssh"] }),
      Date.now(),
    ],
  );
  const joined = await s.client.catalog();
  expect(joined.macosVmNetworkNodes).toEqual([guest]);
  expect(joined.networks[0]?.project?.macosVm).toEqual({ services: false });
  expect(joined).not.toHaveProperty("linuxVmNetworkNodes");

  // Enable the fixture publication directory without contacting the gateway.
  Object.assign(s.gateway.endpoints, {
    directory: s.gateway.endpoints.publications,
  });
  const published = await s.client.catalog();
  expect(published.networks[0]?.project).toEqual({
    linuxVm: false,
    designatedExit: false,
    services: false,
    macosVm: { services: true },
  });
  expect(published).not.toHaveProperty("projectServices");
  expect(JSON.stringify(published)).not.toMatch(
    /guest\.invalid|other\.invalid|provider|guestOrigins|tartMacosEndpoints|macosGuestNodeIds|setupKey|allowedEgress/,
  );

  const legacy = (
    await s.request(s.consumer, "GET", "/v1/catalog?include=deviceAccess")
  ).json();
  expect(legacy).not.toHaveProperty("macosVmNetworkNodes");
  expect(legacy).not.toHaveProperty("defaultNetworkProfileId");
  expect(legacy.networks[0]).not.toHaveProperty("project");
  expect(legacy.versions).toEqual(published.versions);

  await s.storage.run(
    "UPDATE consumers SET authorization_json=json_set(authorization_json,'$.imageIds',json('[]')) WHERE id=?",
    [s.seeded.consumerId],
  );
  const hidden = await s.client.catalog();
  expect(hidden).not.toHaveProperty("macosVmNetworkNodes");
  expect(hidden.networks[0]?.project).not.toHaveProperty("macosVm");
  await s.storage.run(
    "UPDATE consumers SET authorization_json=json_set(authorization_json,'$.imageIds',json_array(?),'$.nodeIds',json_array(?)) WHERE id=?",
    [s.seeded.imageId, s.nodeId, s.seeded.consumerId],
  );
  const denied = await s.client.catalog();
  expect(denied.versions).toEqual(published.versions);
  expect(denied).not.toHaveProperty("macosVmNetworkNodes");
  expect(denied.networks[0]?.project).not.toHaveProperty("macosVm");
  expect(s.api.posts).toEqual([]);
});

const splitDns = "dns/nameservers";
function reloadedDirectory(
  s: Awaited<ReturnType<typeof endpointScenario>>,
  n: ManagedNetwork,
  negativeResolver: typeof projectDns,
) {
  return new NetBirdNetworkGateway(
    {
      managementOrigin: n.endpointOrigin!,
      gatewayId: n.access.gatewayId,
      routingPeerId: "routing",
      tokenFile: "unused",
      consumers: s.consumers,
      nodes: {},
      projectDirectory: { domain: "test.internal", negativeResolver },
    },
    async () => "fixture",
    s.store.claimEffect.bind(s.store),
    s.api.fetch,
  ).endpoints.publications;
}

it("keeps the original project DNS groups across a late create and a developer configuration reload", async () => {
  const { s, a, publish } = await directoryScenario(false, projectDns);
  const original = (await s.store.member(a.id))!;
  const initial = reloadedDirectory(s, original.network, projectDns);
  let late: Record<string, unknown> | undefined;
  s.api.beforeReply = async (kind) => {
    if (kind === splitDns) {
      late = s.api.rows[splitDns]!.pop();
      throw Error("delayed");
    }
  };
  await expect(initial.publish(original, s.store)).rejects.toThrow();
  expect(late?.groups).toEqual([original.network.projectGroupId]);
  await expect(publish()).rejects.toThrow();
  s.api.rows[splitDns]!.push(late!);
  await publish();
  const zone = (await s.store.get(a.network))!.zone!;
  expect(zone.groupId).toBeUndefined();
  expect(zone.nameserverId).toBe(late!.id);
  expect(s.api.posts.filter((k) => k === splitDns)).toHaveLength(1);
  await s.close(a.id);
  await s.release(a.id);
  expect((await s.store.get(a.network))?.state).toBe("closed");
  expect(s.api.rows[splitDns]).toHaveLength(0);
});

it("freezes project DNS at first publication and never retrofits an existing directory", async () => {
  for (const enabled of [true, false]) {
    const { s, a, publish } = await directoryScenario(
      false,
      enabled ? projectDns : undefined,
    );
    const original = (await s.store.get(a.network))!;
    const expected = enabled
      ? {
          domain: "test.internal",
          address: projectDns.ip,
          port: projectDns.port,
        }
      : undefined;
    const before = s.managedGateway.endpoints.publications;
    expect(before.projectResolver(original)).toEqual(expected);
    s.api.lose.add(splitDns);
    await publish();
    const n = (await s.store.get(a.network))!;
    const zone = n.zone!;
    const next = { ...projectDns, port: 5354 };
    const directory = reloadedDirectory(s, n, next);
    expect(directory.projectResolver(n)).toEqual(expected);
    await directory.publish((await s.store.member(a.id))!, s.store);
    await expect(
      s.store.saveZone(n, { ...zone, negativeResolver: next }),
    ).rejects.toThrow("project_directory_changed");
    expect(s.api.posts.filter((k) => k === splitDns)).toHaveLength(
      enabled ? 1 : 0,
    );
    if (enabled) {
      expect(zone.nameserverId).toBeTruthy();
      expect(s.api.rows[splitDns]).toEqual([
        expect.objectContaining({
          id: zone.nameserverId,
          groups: [n.projectGroupId, zone.groupId],
          domains: ["test.internal"],
          enabled: true,
          primary: false,
          search_domains_enabled: false,
          nameservers: [{ ...projectDns, ns_type: "udp" }],
        }),
      ]);
    }
    await s.close(a.id);
    await s.release(a.id);
    expect((await s.store.get(a.network))?.state).toBe("closed");
    expect(s.api.rows[splitDns]).toHaveLength(0);
  }
});

it("won't capture another private suffix, adopt an unclaimed resolver, or remove a replacement", async () => {
  const { s, a, publish } = await directoryScenario(false, projectDns);
  const foreign = {
    id: "foreign",
    name: "managed-elsewhere",
    enabled: true,
    groups: ["all"],
    domains: ["corp.Test.Internal."],
  };
  s.api.rows[splitDns]!.push(foreign);
  await expect(publish()).rejects.toThrow("directory_identity_changed");
  expect(s.api.posts).not.toContain(splitDns);
  foreign.groups = ["other-project"];
  foreign.domains = ["test.internal"];
  s.api.reject = { kind: splitDns, status: 403 };
  await expect(publish()).rejects.toThrow("netbird_api_403");
  expect((await s.store.get(a.network))!.attempted).not.toContain(
    "directory_nameserver",
  );
  delete s.api.reject;
  const savedName = foreign.name;
  foreign.name = "h-dns-" + a.network.replaceAll("-", "");
  await expect(publish()).rejects.toThrow("directory_identity_changed");
  foreign.name = savedName;
  await publish();
  const server = s.api.rows[splitDns]![1]!;
  const original = server.id;
  server.id = "replacement";
  await s.close(a.id);
  await s.release(a.id);
  expect((await s.store.get(a.network))?.state).toBe("closing");
  expect(s.api.rows[splitDns]).toEqual([foreign, server]);
  server.id = original;
  await s.managed.reconcile();
  expect((await s.store.get(a.network))?.state).toBe("closed");
  expect(s.api.rows[splitDns]).toEqual([foreign]);
});

it("exempts only the verified project DNS when checking a site, designated exit and developer", async () => {
  const { s, a, publish } = await directoryScenario(false, projectDns);
  await publish();
  await claimFixture(s, a.id);
  const n = (await s.store.get(a.network))!;
  const zone = n.zone!;
  const rows = s.api.rows;
  const resolvers = rows[splitDns]!;
  const server = resolvers[0]!;
  const site = {
    peerId: "site",
    groupId: "site-clients",
    ip: "100.80.0.3",
    routeId: "site-route",
    domain: "corp.test",
    destination: { cidr: "10.2.0.4/32", protocol: "tcp", ports: [443] },
  } as const;
  const exit = {
    name: "public",
    peerId: "public",
    groupId: "exit-clients",
    ip: "100.80.0.2",
    routeId: "exit-route",
    privateNetwork: site,
  };
  for (const route of [exit, site]) {
    const target = route.peerId + "-router";
    const groups = [route.groupId];
    rows.groups!.push(
      { id: route.groupId, resources_count: 0 },
      { id: target, resources_count: 0, peers: [route.peerId] },
    );
    rows.peers!.push({
      id: route.peerId,
      connected: true,
      ip: route.ip,
      groups: [target],
    });
    rows.policies!.push({
      id: target,
      enabled: true,
      rules: [
        {
          enabled: true,
          action: "accept",
          protocol: "all",
          bidirectional: true,
          sources: groups,
          destinations: [target],
        },
      ],
    });
    rows.routes!.push({
      id: route.routeId,
      enabled: true,
      peer: route.peerId,
      groups,
      masquerade: true,
      skip_auto_apply: false,
      network: route === exit ? "0.0.0.0/0" : site.destination.cidr,
    });
    resolvers.push({
      id: route.peerId + "-dns",
      enabled: true,
      groups,
      primary: route === exit,
      domains: route === exit ? [] : [site.domain],
      nameservers: [{ ip: route.ip, port: 53, ns_type: "udp" }],
    });
  }
  const endpoints = s.managedGateway.endpoints;
  const verify = () => endpoints.verifyExit(exit, n.projectGroupId, zone);
  await verify();
  const binding = endpoints.directory!.developers[s.seeded.consumerId]!;
  rows.peers!.push({ id: binding.peerId, connected: true, groups: [] });
  vi.spyOn(s.store, "developerStatus").mockResolvedValue("online");
  const grant = () => endpoints.directory!.devices(n, s.store, [binding]);
  const saved = { ...server };
  for (const delta of [
    { groups: [n.projectGroupId, zone.groupId, "all"] },
    { domains: ["corp.test"] },
    { primary: true },
    { search_domains_enabled: true },
    { nameservers: [{ ...projectDns, port: 53, ns_type: "udp" }] },
    { name: "foreign" },
    { description: "changed" },
    { enabled: false },
  ]) {
    Object.assign(server, delta);
    await expect(verify()).rejects.toThrow();
    await expect(grant()).rejects.toThrow();
    Object.assign(server, saved);
  }
  const siteDns = resolvers[2]!;
  siteDns.domains = ["corp.test.internal"];
  await expect(
    endpoints.verifyExit(
      { ...exit, privateNetwork: { ...site, domain: "corp.test.internal" } },
      n.projectGroupId,
      zone,
    ),
  ).rejects.toThrow("directory_identity_changed");
  siteDns.domains = [site.domain];
  resolvers.push({ ...server, id: "extra", name: "unexpected" });
  await expect(verify()).rejects.toThrow("exit_dns_changed");
  await expect(grant()).rejects.toThrow();
  resolvers.pop();
  await verify();
  await grant();
  expect(rows.groups!.find((g) => g.id === zone.groupId)?.peers).toEqual([
    binding.peerId,
  ]);
});
