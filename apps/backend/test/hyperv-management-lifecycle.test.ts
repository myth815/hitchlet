import { guestChannel, relayProfile } from "./fixtures/hyperv-linux-project.js";
import { HyperVSshRelay } from "@hitchlet/provider-hyperv/ssh-relay";
import { EndpointApi } from "./fixtures/netbird-endpoints.js";
import { SQLiteManagedNetworks } from "@hitchlet/sqlite/managed-networks";
import { ManagedNetworks } from "../src/workflows/manage-network/managed-networks.js";
import { NetBirdNetworkGateway } from "../src/bootstrap/network/netbird.js";
import Fastify from "fastify";
import { HitchletClient } from "@hitchlet/sdk";
import { registerTicketRoutes } from "../src/entrypoints/http/tickets/ticket-routes.js";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteTicketStore } from "@hitchlet/sqlite/tickets";
import { createLeaseAccess } from "../src/bootstrap/sqlite/access.js";
import { SQLiteLeaseAccessReadStore } from "@hitchlet/sqlite/access";
import { createTicketQueries } from "../src/bootstrap/sqlite/queries.js";
import { createInventoryAdmin } from "../src/bootstrap/sqlite/inventory.js";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import { createHyperVExecutionComposition } from "../src/bootstrap/sqlite/hyperv-runtime-composition.js";
import type {
  HyperVInspection,
  HyperVRuntimeFacts,
  HyperVGuestBootstrapRequest,
  VmAllocationIdentity,
} from "@hitchlet/contracts/internal";
import {
  ProviderConnectionViewSchema,
  HyperVCapabilityAttestationSchema,
} from "@hitchlet/contracts/admin";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
it.each([undefined, "read_only", "differencing"] as const)(
  "normal Hyper-V publication, lease and cleanup with %s tool mode (synthetic Runtime)",
  (mode) => exerciseLease(mode, false),
);
it("delivers, observes and releases a Linux project ticket through the SDK with simulated Hyper-V and NetBird", () =>
  exerciseLease(undefined, true));
async function exerciseLease(
  mode: "read_only" | "differencing" | undefined,
  project: boolean,
) {
  const guestOs = project ? ("linux" as const) : ("windows" as const);
  const templateName = project ? "ubuntu-base" : "windows-base";
  const toolDisk = mode
    ? {
        mode,
        digest: "sha256:" + "d".repeat(64),
        ...(mode === "read_only"
          ? { workspaceJunctions: ["Project\\Intermediate"] }
          : {}),
      }
    : undefined;
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-management-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const db = await openStorage(dir);
  cleanup.push(() => db.close());
  let clock = Date.now();
  const now = () => clock;
  const adminId = randomUUID(),
    installationId = randomUUID(),
    namespace = randomUUID(),
    runtimeId = randomUUID(),
    denyId = randomUUID();
  const authorization = {
    imageIds: "all",
    nodeIds: "all",
    networkProfileIds: "all",
    storageProfileIds: "all",
  };
  await db.run(
    "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms)VALUES(?,'synthetic','human','admin',?,'{}',?,?)",
    [adminId, JSON.stringify(authorization), clock, clock],
  );
  await db.run(
    "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms)VALUES(1,?,1,?)",
    [installationId, clock],
  );
  await db.run(
    "INSERT INTO platform_network_deny_revisions(id,revision,management_deny_rules_json,reason,created_by_consumer_id,created_at_ms)VALUES(?,1,'[]','synthetic',?,?)",
    [denyId, adminId, clock],
  );
  const keyFile = join(dir, "key");
  await writeFile(keyFile, Buffer.alloc(32, 18), { mode: 0o600 });
  const secrets = await LocalSecretStore.open(dir, keyFile);
  const secretRef = await secrets.put("synthetic-runtime-reference");
  const template = {
    configPath: "E:\\Templates\\windows\\Virtual Machines\\base.vmcx",
    configSha256: "b".repeat(64),
    guestOs,
    architecture: "amd64" as const,
    generation: 2 as const,
  };
  const facts: HyperVRuntimeFacts = {
    storageRoot: "D:\\Hitchlet",
    storageLocation: {
      kind: "nas",
      path: "\\\\nas.example.test\\VMs\\Hitchlet",
      backingId: "f".repeat(64),
    },
    toolDiskCache: {
      digests: toolDisk ? [toolDisk.digest] : [],
      readOnlyShare: true,
    },
    nativeRuntimeNamespaceId: namespace,
    available: true,
    hostOS: "windows",
    hostArchitecture: "AMD64",
    hostCpuCount: 8,
    hostMemoryBytes: 16 * 1024 ** 3,
    hyperVVersion: "fixture-1",
    implementedOperations: [
      "inspect",
      "import",
      "configure",
      "start",
      "stop",
      "remove",
    ],
    templates: [
      {
        name: templateName,
        template,
        artifactDigest: "sha256:" + "c".repeat(64),
        proofKind: "sealed_export_bundle_v1",
        sealedAt: new Date(clock).toISOString(),
      },
    ],
  };
  const probe = vi.fn(async () => {
    throw Error("Hyper-V must never use Docker probe");
  });
  const admin = createInventoryAdmin(db, {
    now: now,
    readSecret: (ref) => secrets.get(ref),
    enabledExecutionMode: "hyperv",
    hyperVFactsForRevision: async () => structuredClone(facts),
    dockerFactsForRevision: probe,
  });
  const profile = {
    switchName: "Default Switch",
    runtimeAgent: {
      id: runtimeId,
      baseUrl: "https://synthetic.invalid",
      tokenSecretRef: secretRef,
      caSecretRef: secretRef,
      clientCertSecretRef: secretRef,
      clientKeySecretRef: secretRef,
    },
    managementDenyRevisionId: denyId,
    managementDenyRules: [],
  };
  const discovered = await admin.discoverHyperV({
    backendKind: "hyperv",
    runtimeIdentityId: runtimeId,
    runtimeProfile: profile,
  });
  expect(discovered?.state).toBe("succeeded");
  const connectionId = String(
    (discovered?.result as Record<string, unknown>).connectionId,
  );
  expect(
    ProviderConnectionViewSchema.array().parse(
      await admin.listConnections(),
    )[0],
  ).toMatchObject({
    backendKind: "hyperv",
    evidence: { nativeRuntimeNamespaceId: namespace },
  });
  const duplicate = await admin.discoverHyperV({
    backendKind: "hyperv",
    runtimeIdentityId: randomUUID(),
    runtimeProfile: profile,
  });
  expect(duplicate?.result).toMatchObject({
    duplicateRuntime: true,
    connectionId,
  });
  const machine = await admin.createMachine({
    name: "synthetic Hyper-V host",
    hostOs: "windows",
    architecture: "amd64",
    capacity: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 0 },
    operatorId: adminId,
  });
  const node = await admin.registerNode({
    name: "synthetic Hyper-V node",
    machineId: machine.id,
    connectionId,
    operatorId: adminId,
  });
  expect(node.admission).toBe("disabled");
  const { runtimeAgent: _, ...deviceProfile } = profile;
  await expect(
    admin.configureHyperVNodeRuntime({
      nodeId: node.id,
      expectedVersion: 1,
      config: deviceProfile,
      operatorId: adminId,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
  const configured = await admin.configureHyperVNodeRuntime({
    nodeId: node.id,
    expectedVersion: 1,
    config: profile,
    operatorId: adminId,
    requestId: randomUUID(),
  });
  expect(configured.version).toBe(2);
  const network = await admin.createProfile("network", {
    name: "synthetic trusted NAT",
    config: {
      allowedEgress: [],
      allowedIngressSourceCidrs: [],
      ipv6: "disabled",
    },
    authorizedConsumerIds: [adminId],
  });
  const scope = {
    status: "passed" as const,
    summary: "SYNTHETIC ONLY: not hardware qualification",
    evidenceRef: "synthetic-only",
  };
  const attestation = {
    backendKind: "hyperv" as const,
    expectedNamespaceId: namespace,
    expectedHyperVVersion: "fixture-1",
    templateRef: templateName,
    templateDigest: facts.templates[0]!.artifactDigest,
    guestOs,
    architecture: "amd64" as const,
    checkedAt: new Date(clock).toISOString(),
    report: {
      runId: randomUUID(),
      sha256: "e".repeat(64),
      scopes: {
        resourceLimits: scope,
        sshBootstrap: scope,
        cleanupRecovery: scope,
      },
    },
    networkProfileRevisionIds: [],
    storageProfileRevisionIds: [],
  };
  expect(HyperVCapabilityAttestationSchema.safeParse(attestation).success).toBe(
    true,
  );
  await expect(
    admin.attestHyperVNodeCapabilities({
      ...attestation,
      nodeId: node.id,
      expectedVersion: configured.version,
      expectedNamespaceId: randomUUID(),
      operatorId: adminId,
      requestId: randomUUID(),
    }),
  ).rejects.toThrow("qualification");
  const qualified = await admin.attestHyperVNodeCapabilities({
    ...attestation,
    nodeId: node.id,
    expectedVersion: configured.version,
    operatorId: adminId,
    requestId: randomUUID(),
  });
  expect(qualified.admission).toBe("enabled");
  expect(
    await admin.configureEngineStorage(
      node.id,
      {
        kind: "nas",
        path: facts.storageLocation!.path,
        expectedRevisionId: null,
      },
      adminId,
      randomUUID(),
    ),
  ).toMatchObject(facts.storageLocation!);
  clock += 46000;
  expect(await admin.refreshHyperVObservations()).toMatchObject({
    checked: 1,
    refreshed: 1,
  });
  clock += 46_000;
  const writeError = new Error("synthetic Hyper-V observation write failure");
  const failedWrite = vi.spyOn(db, "run").mockRejectedValueOnce(writeError);
  try {
    await expect(admin.refreshHyperVObservations()).rejects.toBe(writeError);
  } finally {
    failedWrite.mockRestore();
  }
  expect(
    await db.get(
      "SELECT observed_health,observed_at_ms FROM nodes WHERE id=?",
      [node.id],
    ),
  ).toEqual({
    observed_health: "healthy",
    observed_at_ms: BigInt(clock - 46_000),
  });
  const proof = facts.templates[0]!;
  facts.templates = [];
  clock += 46000;
  expect(await admin.refreshHyperVObservations()).toMatchObject({
    checked: 1,
    unhealthy: 1,
  });
  facts.templates = [proof];
  clock += 46000;
  expect(await admin.refreshHyperVObservations()).toMatchObject({
    refreshed: 1,
  });
  const draft = await admin.createDraft({
    name: "Synthetic tenant VM",
    version: "v1",
    backendKind: "hyperv",
    kind: "vm",
    architecture: "amd64",
    guestOs,
    artifactRef: templateName,
    digest: proof.artifactDigest,
    minimumResources: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
    bootstrap: {
      mechanism: "hyperv-guest-bootstrap-v1",
      contractVersion: "1",
      identityReset: true,
    },
    access: {
      accessProtocols: ["ssh"],
      ports: [22],
      account: "workspace",
      allowedSourceCidrs: [],
      discovery: "guest_ipv4",
      readiness: "authenticated_ssh",
    },
    authorizedConsumerIds: [adminId],
  });
  const resources = {
    request: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
    limit: { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 },
    isolation: "virtual_machine" as const,
    scratchEnforcement: "best_effort" as const,
    accelerators: [],
  };
  const validation = await admin.scheduleValidation({
    versionId: draft.versionId,
    imageArtifactId: draft.artifactId,
    nodeId: node.id,
    networkProfileId: network.id,
    storage: [],
    resources,
    deadlineSeconds: 300,
    requestedBy: adminId,
  });
  expect(validation.scheduler).toBe("queued");
  const {
    publicKey: hostPublicKey,
    fingerprint,
    privateKey,
  } = createEd25519Fixture();
  const api = new EndpointApi();
  const store = new SQLiteManagedNetworks(db);
  const gateway = new NetBirdNetworkGateway(
    {
      gatewayId: randomUUID(),
      managementOrigin: "https://fixture.invalid",
      tokenFile: "unused",
      routingPeerId: "unused",
      consumers: { [adminId]: "test" },
      nodes: {},
      hypervLinuxEndpoints: { [node.id]: "https://ubuntu.invalid" },
    },
    async () => "test",
    store.claimEffect.bind(store),
    api.fetch,
  );
  const managedNetworks = new ManagedNetworks(store, gateway);
  let publicKey = "",
    owner = "",
    enrollments = 0,
    checks = 0;
  let disconnected = false;
  if (project) {
    const channel = await guestChannel(
      privateKey,
      () => publicKey,
      () => owner,
      (body) => {
        if (body.owner !== owner || body.origin !== "https://ubuntu.invalid")
          throw Error("wrong project target");
        const proof = {
          address: "100.90.0.2",
          publicKey: "test-public-key",
          fqdn: body.hostname + ".netbird.selfhosted",
        };
        if (body.setupKey) {
          if (body.setupKey !== "ephemeral-only" || enrollments++)
            throw Error("duplicate login");
          const key = api.rows["setup-keys"]![0]!;
          key.used_times = 1;
          api.rows.peers!.push({
            id: "ubuntu",
            name: body.hostname,
            ip: proof.address,
            dns_label: proof.fqdn,
            connected: true,
            groups: [{ id: (key.auto_groups as string[])[0] }],
          });
        } else checks++;
        if (disconnected) throw Error("offline");
        return proof;
      },
    );
    cleanup.push(channel.close);
    const relay = vi
      .spyOn(HyperVSshRelay.prototype, "ensure")
      .mockResolvedValue(channel.endpoint);
    cleanup.push(async () => relay.mockRestore());
  }
  const states = new Map<string, HyperVInspection>();
  let creates = 0;
  const runtime = {
    inspect: async (
      identity: VmAllocationIdentity,
    ): Promise<HyperVInspection> => {
      const observed = states.get(identity.allocationId);
      return observed
        ? structuredClone({ ...observed, identity })
        : {
            identity,
            presence: "absent",
            inventoryComplete: true,
            bootstrapStatus: "not_implemented",
          };
    },
    reconcile: async (request: any) => {
      creates++;
      if (project && request.identity.purpose === "tenant") {
        publicKey = request.linuxBootstrap.clientPublicKey;
        owner = request.linuxProjectOwner;
      } else expect(request.linuxProjectOwner).toBeUndefined();
      const v: HyperVInspection = {
        identity: request.identity,
        presence: "present",
        inventoryComplete: true,
        bootstrapStatus: "not_implemented",
        requestedEnvironment: { guestOs, architecture: "amd64" },
        vm: {
          id: randomUUID(),
          ...(project && { linuxHostPublicKey: hostPublicKey }),
          ...(request.toolDisk?.mode === "differencing"
            ? { toolDisk: request.toolDisk }
            : {}),
          owner: "synthetic",
          directory: "E:\\Hitchlet\\allocation",
          configurationPath: "E:\\Hitchlet\\allocation\\base.vmcx",
          diskPaths: ["E:\\Hitchlet\\allocation\\disk.vhdx"],
          cpus: 2,
          memoryMiB: 2048,
          dynamicMemory: false,
          generation: 2,
          state: "running",
          switchNames: ["Default Switch"],
          dynamicMac: true,
          ipv4: ["192.0.2.7"],
        },
      };
      states.set(request.identity.allocationId, v);
      return structuredClone(v);
    },
    bootstrapApply: async (request: HyperVGuestBootstrapRequest) => {
      const v = states.get(request.identity.allocationId)!;
      const { clientPublicKey: _, ...fields } = request;
      v.bootstrapStatus = "applied";
      v.bootstrapReceipt = {
        ...fields,
        status: "applied",
        hostPublicKey,
        hostKeyFingerprint: fingerprint,
        observedAt: new Date(clock).toISOString(),
      };
      return structuredClone(v);
    },
    stop: async (identity: VmAllocationIdentity) => {
      const v = states.get(identity.allocationId);
      if (v?.vm) v.vm.state = "stopped";
      return runtime.inspect(identity);
    },
    destroy: async (identity: VmAllocationIdentity) => {
      states.delete(identity.allocationId);
      return runtime.inspect(identity);
    },
  };
  const composition = createHyperVExecutionComposition({
    ...(project && { managedNetworks }),
    storage: db,
    secrets,
    installationId,
    controllerEpoch: 1,
    now,
    resolveRuntime: async (plan) => ({
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      connectionRevisionId: plan.identity.connectionRevisionId,
      artifactDigest: plan.artifact.digest,
      template,
      switchName: "Default Switch",
      ...(project && plan.guestProject && { sshRelay: relayProfile }),
      runtime,
    }),
    resolveCleanupRuntime: async (plan) => ({
      runtimeIdentityId: plan.identity.runtimeIdentityId,
      connectionRevisionId: plan.identity.connectionRevisionId,
      artifactDigest: plan.artifact.digest,
      runtime,
    }),
    ssh: {
      verify: async (i) => ({
        authenticated: true,
        username: i.username,
        hostKeyFingerprint: i.hostKeyFingerprint,
        clientPublicKeyFingerprint: i.clientPublicKeyFingerprint,
        guestOs: i.guestOs,
        architecture: i.architecture,
        scratchWritable: true,
        ...(i.toolDisk ? { toolDiskVerified: true as const } : {}),
      }),
    },
  });
  expect(await composition.worker.run(validation.operationId!)).toBe(true);
  const provision = await db.get<{ state: string; result_json: string }>(
    "SELECT state,result_json FROM operations WHERE id=?",
    [validation.operationId],
  );
  expect(provision?.state, JSON.stringify(provision)).toBe("succeeded");
  const cleanupOp = await db.get<{ id: string }>(
    "SELECT id FROM operations WHERE kind='allocation.cleanup' AND allocation_id=?",
    [validation.allocationId],
  );
  expect(cleanupOp).toBeTruthy();
  expect(await composition.worker.run(cleanupOp!.id)).toBe(true);
  expect(await admin.getValidation(validation.validationId)).toMatchObject({
    testOutcome: "passed",
    cleanupStatus: "complete",
  });
  const version = await admin.getDraftVersion(draft.versionId);
  facts.templates = [];
  await expect(
    admin.publishVersion(draft.versionId, version!.version.entityVersion),
  ).rejects.toMatchObject({ code: "conflict" });
  facts.templates = [proof];
  expect(
    await admin.publishVersion(draft.versionId, version!.version.entityVersion),
  ).toMatchObject({ status: "published" });
  const prewarm = { nodeId: node.id, artifactId: draft.artifactId };
  expect(await admin.prewarmImageCache(prewarm)).toEqual({
    state: "ready",
    operationId: null,
  });
  facts.templates = [];
  expect(await admin.prewarmImageCache(prewarm)).toEqual({ state: "conflict" });
  facts.templates = [proof];
  // The tenant describes the environment, never a host/backend/node.
  const request = {
    image: { versionId: draft.versionId },
    kind: "vm",
    guestOs,
    allowedArchitectures: ["amd64"],
    resources: {
      cpuMillis: 2000,
      memoryMiB: 2048,
      scratchMiB: 0,
      isolation: "virtual_machine",
      ...(toolDisk ? { toolDisk } : {}),
    },
    networkProfileId: network.id,
    ...(project && {
      network: {
        mode: "new",
        name: "Ubuntu project",
        lifetime: "while_in_use",
      } as const,
    }),
    lease: { requestedSeconds: 900 },
  } as const;
  await db.run(
    "INSERT INTO policies(id,name,kind,config_json,created_at_ms,updated_at_ms) VALUES(?,'destroy','lifecycle','{}',?,?)",
    [randomUUID(), clock, clock],
  );
  await db.run("UPDATE consumers SET quota_json=? WHERE id=?", [
    JSON.stringify({
      maxQueuedTickets: 10,
      maxActiveTickets: 2,
      maxLeaseTtlSeconds: 1800,
      maxLifetimeSeconds: 86400,
      maxResources: { cpuMillis: 4000, memoryMiB: 8192, scratchMiB: 1024 },
    }),
    adminId,
  ]);
  const queries = createTicketQueries(db, now);
  const sdk = async () => {
    const app = Fastify();
    cleanup.push(() => app.close());
    registerTicketRoutes(app, {
      applications: composition.tickets,
      delegations: composition.tickets.delegations,
      endings: composition.tickets,
      queries,
      readyInventory: { read: vi.fn() },
      cleanupProof: { read: vi.fn() },
      eventReader: { page: vi.fn() },
      identify: async () => ({
        principalId: adminId,
        consumerId: adminId,
        consumerStatus: "active",
        role: "admin",
        scopes: ["tickets:read", "tickets:write"],
        source: "session",
      }),
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new HitchletClient(address, {
      auth: { kind: "cookie", csrfToken: "fixture" },
    });
    return client;
  };
  const ticket = project
    ? {
        ticketId: (await (await sdk()).tickets.acquire(request)).ticket.id,
      }
    : await composition.tickets.acquire(adminId, "hyperv-tenant", request);
  if (!project)
    expect(
      await composition.tickets.acquire(adminId, "hyperv-tenant", request),
    ).toMatchObject({ ticketId: ticket.ticketId, replayed: true });
  const allocation = await composition.tickets.reserveNext();
  expect(allocation).toMatchObject({
    ticketId: ticket.ticketId,
    nodeId: node.id,
  });
  const operation = await db.get<{ id: string }>(
    "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.provision'",
    [allocation!.allocationId],
  );
  expect(await composition.worker.run(operation!.id)).toBe(true);
  const ready = await queries.get(adminId, ticket.ticketId);
  expect(ready).toMatchObject({
    phase: "ready",
    networkMode: "trusted_nat",
    placement: {
      provider: "hyperv",
      architecture: "amd64",
      guestOs,
    },
  });
  expect(
    states.get(allocation!.allocationId)?.bootstrapReceipt?.toolDisk,
  ).toEqual(toolDisk);
  expect(ready?.acceptedRequest.resources.toolDisk).toEqual(toolDisk);
  if (project) {
    await composition.leases.maintainAutomatically(adminId, ticket.ticketId, {
      generation: 1,
      expectedLeaseVersion: ready!.lease!.version,
    });
    expect(await composition.leases.reconcilePending()).toBe(1);
  } else {
    const claim = await composition.leases.renew(
      adminId,
      ticket.ticketId,
      "claim",
      {
        generation: 1,
        expectedLeaseVersion: ready!.lease!.version,
        requestedTtlSec: 900,
      },
    );
    expect(claim.outcome).toBe("pending");
    if (claim.outcome !== "pending") throw Error("claim not pending");
    expect(await composition.leases.reconcilePending()).toBe(1);
    expect(
      (await composition.leases.get(adminId, ticket.ticketId, claim.renewal.id))
        ?.state,
    ).toBe("confirmed");
  }
  const access = await createLeaseAccess(
    db,
    new SQLiteLeaseAccessReadStore(db),
    now,
    secrets,
  ).get(adminId, ticket.ticketId, "access", 1);
  expect(access.access).toMatchObject({
    host: project ? "127.0.0.1" : "192.0.2.7",
    hostKeyFingerprint: fingerprint,
  });
  expect(access.authentication.kind).toBe("ephemeral_private_key");
  if (project) {
    expect(enrollments).toBe(1);
    expect(api.rows["setup-keys"]).toHaveLength(0);
    expect(JSON.stringify([ticket, ready])).not.toMatch(
      /ubuntu\.invalid|setupKey|ephemeral-only|linuxProjectOwner/,
    );
    const saved = await db.get<{ body: string }>(
      "SELECT actual_resources_json AS body FROM allocations WHERE id=?",
      [allocation!.allocationId],
    );
    expect(saved?.body).not.toContain("ephemeral-only");
    const objects = JSON.parse(saved!.body).objects;
    expect(objects[0].details.guestProject.ticketId).toBe(ticket.ticketId);
    for (const state of ["unknown", "healthy"]) {
      clock += 30001;
      disconnected = state === "unknown";
      await composition.worker.reconcile();
      expect(
        await db.get(
          "SELECT json_extract(result_json,'$.integrity.state') AS state FROM operations WHERE id=?",
          [operation!.id],
        ),
      ).toEqual({ state });
    }
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(enrollments).toBe(1);
  }
  // The SDK already claimed its full requested horizon automatically.
  if (!project) {
    const claimed = await queries.get(adminId, ticket.ticketId);
    clock += 1000;
    const renewal = await composition.leases.renew(
      adminId,
      ticket.ticketId,
      "renew",
      {
        generation: 1,
        expectedLeaseVersion: claimed!.lease!.version,
        requestedTtlSec: 900,
      },
    );
    expect(renewal.outcome).toBe("pending");
    if (renewal.outcome !== "pending") throw Error("renewal not pending");
    expect(await composition.leases.reconcilePending()).toBe(1);
    expect(
      (
        await composition.leases.get(
          adminId,
          ticket.ticketId,
          renewal.renewal.id,
        )
      )?.state,
    ).toBe("confirmed");
  }
  const returningAccess = createLeaseAccess(
    db,
    new SQLiteLeaseAccessReadStore(db),
    now,
    {
      async get(ref) {
        const key = await secrets.get(ref);
        await composition.tickets.cancel(ticket.ticketId, adminId);
        return key;
      },
    },
  );
  await expect(
    returningAccess.get(adminId, ticket.ticketId, "access-races-return", 1),
  ).rejects.toMatchObject({ code: "lease_not_accessible" });
  expect(
    await db.get(
      "SELECT response_status,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.access' AND idempotency_key='access-races-return'",
      [adminId],
    ),
  ).toEqual({ response_status: null, safe_response_json: null });
  const termination = await db.get<{ id: string }>(
    "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
    [allocation!.allocationId],
  );
  expect(await composition.worker.run(termination!.id)).toBe(true);
  expect(await queries.get(adminId, ticket.ticketId)).toMatchObject({
    phase: "released",
    cleanupStatus: "complete",
  });
  expect(creates).toBe(2);
  expect(states.size).toBe(0);
  if (project) {
    await managedNetworks.reconcile();
    expect(api.rows.peers).toHaveLength(0);
    expect((await store.member(ticket.ticketId))?.state).toBe("detached");
    expect(
      await db.get(
        "SELECT count(*) AS n FROM managed_networks WHERE state<>'closed'",
      ),
    ).toEqual({ n: 0n });
  }
  expect(
    await db.get(
      "SELECT count(*) as n FROM capacity_claims WHERE state!='released'",
    ),
  ).toEqual({ n: 0n });
  expect(probe).not.toHaveBeenCalled();

  if (!toolDisk) return;
  await db.run(
    "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.toolDiskCache',json(?)) WHERE id=?",
    [JSON.stringify(["malformed"]), node.id],
  );
  expect(
    (await composition.tickets.preview(adminId, request)).eligibleNodeIds,
  ).toEqual([]);
  const { toolDisk: _tool, ...plainResources } = request.resources;
  expect(
    (
      await composition.tickets.preview(adminId, {
        ...request,
        resources: plainResources,
      })
    ).eligibleNodeIds,
  ).toEqual([node.id]);
  facts.toolDiskCache = { digests: [], readOnlyShare: false };
  clock += 46_000;
  await admin.refreshHyperVObservations();
  expect(
    (await composition.tickets.preview(adminId, request)).eligibleNodeIds,
  ).toEqual([]);
  facts.toolDiskCache = { digests: [toolDisk.digest], readOnlyShare: false };
  clock += 46_000;
  await admin.refreshHyperVObservations();
  expect(
    (await composition.tickets.preview(adminId, request)).eligibleNodeIds,
  ).toEqual(toolDisk.mode === "read_only" ? [] : [node.id]);
  facts.toolDiskCache.readOnlyShare = true;
  clock += 46_000;
  await admin.refreshHyperVObservations();
  expect(
    (await composition.tickets.preview(adminId, request)).eligibleNodeIds,
  ).toEqual([node.id]);
  const client = await sdk();
  const sdkTicket = await client.tickets.acquire(request);
  const withdraw = async () => {
    facts.toolDiskCache = {
      digests: toolDisk.mode === "read_only" ? [toolDisk.digest] : [],
      readOnlyShare: false,
    };
    expect(await admin.refreshHyperVObservations()).toMatchObject({
      refreshed: 1,
    });
  };
  const reserve = SQLiteTicketStore.prototype.reservePlacement;
  const commit = db.commitFoundationTicket.bind(db);
  // The cache can change before the authoritative read or after it, before the write lock.
  for (const window of ["before_read", "before_commit"] as const) {
    clock += 46_000;
    const race =
      window === "before_read"
        ? vi
            .spyOn(SQLiteTicketStore.prototype, "reservePlacement")
            .mockImplementationOnce(async function (
              this: SQLiteTicketStore,
              reservation,
            ) {
              await withdraw();
              return reserve.call(this, reservation);
            })
        : vi
            .spyOn(db, "commitFoundationTicket")
            .mockImplementationOnce(async (write) => {
              await withdraw();
              return commit(write);
            });
    try {
      expect(await composition.tickets.reserveNext()).toBeNull();
      expect(race).toHaveBeenCalledOnce();
    } finally {
      race.mockRestore();
    }
    const queued = await db.get<{
      phase: string;
      reason: string;
      allocations: bigint;
    }>(
      `SELECT t.phase,t.scheduling_reason_json AS reason,
         (SELECT count(*) FROM allocations a WHERE a.ticket_id=t.id) AS allocations
       FROM tickets t WHERE t.id=?`,
      [sdkTicket.ticket.id],
    );
    expect(queued).toMatchObject({ phase: "queued", allocations: 0n });
    expect(JSON.parse(queued!.reason).reasonCodes).toContain(
      toolDisk.mode === "read_only"
        ? "tool_disk_read_only_share_unavailable"
        : "tool_disk_not_cached",
    );
    facts.toolDiskCache = {
      digests: [toolDisk.digest],
      readOnlyShare: toolDisk.mode === "read_only",
    };
    clock += 46_000;
    expect(await admin.refreshHyperVObservations()).toMatchObject({
      refreshed: 1,
    });
  }
  const sdkAllocation = await composition.tickets.reserveNext();
  expect(sdkAllocation?.ticketId).toBe(sdkTicket.ticket.id);
  async function runOperation(kind: string) {
    const op = await db.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind=?",
      [sdkAllocation!.allocationId, kind],
    );
    expect(await composition.worker.run(op!.id)).toBe(true);
  }
  await runOperation("allocation.provision");
  expect(
    states.get(sdkAllocation!.allocationId)?.bootstrapReceipt?.toolDisk,
  ).toEqual(toolDisk);
  await client.tickets.end(sdkTicket.ticket.id);
  await runOperation("allocation.cleanup");
  expect((await queries.get(adminId, sdkTicket.ticket.id))?.cleanupStatus).toBe(
    "complete",
  );
  expect(states.size).toBe(0);
  expect(
    await db.get(
      "SELECT count(*) AS n FROM capacity_claims WHERE state!='released'",
    ),
  ).toEqual({ n: 0n });
}
