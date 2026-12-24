import { SQLiteRecoveryStore } from "@hitchlet/sqlite/maintenance";
import { SQLiteAccessMaterialStore as AccessMaterials } from "@hitchlet/sqlite/access";
import Database from "better-sqlite3";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HITCHLET_PLATFORM_CONSUMER_ID,
  HYPERV_UBUNTU_PLATFORM_BOOTSTRAP,
  type HyperVUbuntuRequest,
} from "@hitchlet/contracts/admin";
import { HitchletClient } from "@hitchlet/sdk";
import { hyperVRuntimeActionRequestSchema } from "@hitchlet/contracts/internal";
import {
  HostEnrollmentSshConnection,
  type SshReadinessInput,
} from "@hitchlet/provider-ssh";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import {
  prepareMachineAdmission,
  SQLiteHitchletTicketLedger,
  SQLiteTicketStore,
} from "@hitchlet/sqlite/tickets";
import { openStorageForWriteLockTest } from "./fixtures/sqlite-write-lock.js";
import {
  SQLiteHyperVUbuntuStore,
  SQLiteOperationStore,
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import {
  SQLiteHostEnrollmentStore,
  SQLiteHostRetirementStore,
} from "@hitchlet/sqlite/inventory";
import { TicketLifecycleAction } from "@hitchlet/contracts/ticket-lifecycle";
import { expect, it, vi } from "vitest";
import { createEd25519Fixture } from "./fixtures/ed25519.js";
import { buildApp } from "../dist/bootstrap/storage.js";
import { DockerSshConnections } from "../dist/bootstrap/providers/runtime/docker-connections.js";
import { LocalSecretStore } from "../dist/bootstrap/local-secret-store.js";
import { createLeaseService } from "../dist/bootstrap/sqlite/leases.js";
import { createConsumerTicketLifecycle } from "../dist/bootstrap/sqlite/consumer-ticket-lifecycle.js";
import { createOperationWorker } from "../dist/bootstrap/sqlite/operation-worker.js";
import { loadConfig } from "../dist/bootstrap/config.js";
import { recoverCleanup } from "@hitchlet/environment-lifecycle";
import { createDockerExecution } from "../dist/bootstrap/providers/runtime/docker-runtime.js";
import { resourceManifest } from "@hitchlet/environments";
import { roleScopes } from "@hitchlet/access";
import type {
  ExecutionPort,
  Inspection,
  OwnedResource,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { restoreLedger } from "@hitchlet/sqlite/maintenance";
import { acceptRecoveryControls } from "../dist/workflows/maintain-controller/controller-recovery.js";

/** Hashes the same JSON material passed across the execution provider boundary. */
function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Provides synthetic Hyper-V observations while leaving operations and claims on real SQLite. */
function syntheticHyperV(engineId: string) {
  const vmId: string = randomUUID();
  const guestSystemUuid: string = randomUUID();
  let present: boolean = false;
  let observed: "running" | "stopped" | "absent" | "unknown" = "running";
  let observedEngineId: string = engineId;
  let observedGuestHost: string | undefined;
  let pendingObservation: (() => Promise<void>) | undefined;
  const actions: string[] = [];

  /** Returns the owned VM carrying the exact frozen provision identity and evidence. */
  function owned(plan: ProvisionPlan): OwnedResource {
    return {
      id: vmId,
      kind: "vm",
      ownership: "owned",
      identity: plan.identity,
      contractHash: plan.resolved.contractHash,
      details: { nativeName: "synthetic-ubuntu" },
      evidence: {
        artifactDigest: plan.artifact.digest,
        resourcesHash: hash(plan.resources),
        networkHash: hash(plan.resolved.network),
        mountsHash: hash(plan.resolved.mounts),
        accessProtocol: plan.accessProtocol,
      },
    };
  }

  const provider: ExecutionPort = {
    async create(plan, journal) {
      expect(plan.identity.purpose).toBe("tenant");
      expect(plan.runtimeConfig?.managedHyperVUbuntu).toBe(true);
      await journal.beforeCreate?.({
        kind: "vm",
        name: "synthetic-ubuntu",
        requestHash: hash(plan),
      });
      present = true;
      actions.push("create");
      const resource: OwnedResource = owned(plan);
      await journal.recordCreated(resource);
      return [resource];
    },
    async inspect(plan) {
      const evidence = {
        completeness: "complete" as const,
        identity: plan.identity,
        runtime: {
          runtimeIdentityId: plan.identity.runtimeIdentityId,
          connectionRevisionId: plan.identity.connectionRevisionId,
        },
      };
      if (plan.executionPhase === "observe") {
        const pending: (() => Promise<void>) | undefined = pendingObservation;
        pendingObservation = undefined;
        await pending?.();
        if (observed === "unknown")
          return { presence: "unknown", reason: "native_inventory_incomplete" };
        if (observed === "absent") return { presence: "absent", evidence };
        const integrity: Extract<
          Inspection,
          { presence: "present" }
        >["integrity"] =
          observed === "stopped"
            ? { state: "lost", reason: "native_vm_not_running" }
            : { state: "healthy" };
        return {
          presence: "present",
          evidence: { ...evidence, objects: [owned(plan)] },
          integrity,
          infrastructure: {
            vmId,
            guestSystemUuid,
            engineId: observedEngineId,
            ...(observedGuestHost ? { guestHost: observedGuestHost } : {}),
          },
        };
      }
      return present
        ? {
            presence: "present",
            evidence: { ...evidence, objects: [owned(plan)] },
          }
        : { presence: "absent", evidence };
    },
    async ready(plan, inventory) {
      return {
        identity: plan.identity,
        artifactDigest: plan.artifact.digest,
        contractHash: plan.resolved.contractHash,
        ...resourceManifest(plan, inventory.objects),
        objectIds: [vmId],
        effectiveResources: {
          limits: plan.resources.limit,
          cpuEnforcement: "hard",
          memoryEnforcement: "hard",
          scratchEnforcement: "best_effort",
          acceleratorAssignments: [],
        },
        networkRevisionId: plan.resolved.network.revisionId,
        networkContractHash: hash(plan.resolved.network),
        mountContractHash: hash(plan.resolved.mounts),
        accessProtocol: plan.accessProtocol,
        bootstrapComplete: true,
        offlineLeaseEnforcement: "unsupported",
        infrastructure: { vmId, guestSystemUuid, engineId },
        guestOsRelease: "Ubuntu 24.04 LTS",
      };
    },
    async revokeStop() {
      actions.push("stop");
    },
    async destroy(_plan, resource) {
      expect(resource.id).toBe(vmId);
      actions.push("destroy");
      present = false;
    },
  };
  return {
    provider,
    vmId,
    guestSystemUuid,
    actions,
    observe(state: typeof observed, reportedEngineId: string = engineId): void {
      observed = state;
      observedEngineId = reportedEngineId;
    },
    loseVm(): void {
      present = false;
    },
    guestAddress(host: string): void {
      observedGuestHost = host;
    },
    holdObservation(pending: () => Promise<void>): void {
      pendingObservation = pending;
    },
  };
}

/** Advances just the durable audit cursor so the fixture does not wait on the wall clock. */
async function makeAuditDue(db: Storage, operationId: string): Promise<void> {
  await db.run(
    "UPDATE operations SET result_json=json_set(result_json,'$.integrity.nextCheckAtMs',0) WHERE id=?",
    [operationId],
  );
}

/** Provides verified native Docker facts while leaving guest resolution to the real binding. */
function mockVerifiedGuestDocker(db: Storage, engineId: string) {
  const bindings = new SQLiteRuntimeBindings(db);
  return vi
    .spyOn(DockerSshConnections.prototype, "discoverHyperVGuest")
    .mockImplementation(async (id) => {
      const guest = await bindings.hyperVGuestDockerTarget(id);
      if (!guest) return undefined;
      return {
        generation: guest.identity.generation,
        operationId: guest.identity.operationId,
        vmId: guest.vmId,
        guestHost: guest.guestHost,
        secretVersionRef: guest.ssh.privateKeySecretRef,
        evidence: {
          engineId,
          dockerVersion: "29.1.3",
          apiVersion: "1.52",
          minimumApiVersion: "1.44",
          transport: "ssh",
          os: "linux",
          architecture: "amd64",
          cpuCount: 4,
          memoryBytes: 6 * 1024 ** 3,
          containerCount: 0,
          unmanagedContainerCount: 0,
        },
      };
    });
}

/** Provides a persisted Hyper-V guest profile and fixture-local encrypted secret store. */
async function seedGuestDockerCredentials(
  db: Storage,
  directory: string,
  nodeId: string,
  secretRef: string,
) {
  const masterKeyFile = join(directory, "fixture.key");
  await writeFile(masterKeyFile, Buffer.alloc(32), { mode: 0o600 });
  const secrets = await LocalSecretStore.open(directory, masterKeyFile);
  const runtimeProfile = {
    switchName: "Default Switch",
    managementDenyRevisionId: randomUUID(),
    managementDenyRules: [],
    runtimeAgent: {
      id: randomUUID(),
      baseUrl: "https://runtime.example.test",
      tokenSecretRef: secretRef,
      caSecretRef: secretRef,
      clientCertSecretRef: secretRef,
      clientKeySecretRef: secretRef,
    },
    infrastructureGuest: {
      artifactRef: "fixture-ubuntu",
      username: "platform",
      hostPublicKey: "ssh-ed25519 AAAA",
      privateKeySecretRef: secretRef,
    },
  };
  await db.run(
    "UPDATE nodes SET config_json=json_set(config_json,'$.runtimeProfile',json(?)) WHERE id=?",
    [JSON.stringify(runtimeProfile), nodeId],
  );
  return { masterKeyFile, secrets };
}

/** Seeds one already discovered runtime and its verified, active connection. */
async function seedConnection(
  db: Storage,
  kind: "hyperv" | "docker",
  nativeId: string,
  now: number,
) {
  const runtimeId: string = randomUUID();
  const connectionId: string = randomUUID();
  const revisionId: string = randomUUID();
  await db.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,?,?,?,?)",
      params: [
        runtimeId,
        kind,
        kind === "hyperv" ? "hyperv_host" : "docker_engine",
        nativeId,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)",
      params: [connectionId, kind, runtimeId, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,?,'1',?,?,?,?)",
      params: [
        revisionId,
        connectionId,
        kind === "docker" ? "https://portainer.example.test" : "fixture",
        runtimeId,
        now,
        JSON.stringify({
          os: "linux",
          architecture: "amd64",
          cpuCount: 4,
          memoryBytes: 6 * 1024 ** 3,
          ...(kind === "docker" ? { dockerVersion: "29.1.3" } : {}),
        }),
        now,
      ],
    },
    {
      kind: "run",
      sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
      params: [revisionId, connectionId],
    },
  ]);
  return { runtimeId, connectionId };
}

/** Seeds upstream inventory only. Base operations, child publication, and release use production entry points. */
async function seedInventory(db: Storage) {
  const now: number = Date.now();
  const actor: string = randomUUID();
  const token: string = "hcl_" + "h".repeat(43);
  const installationId: string = randomUUID();
  const machineId: string = randomUUID();
  const rootPoolId: string = randomUUID();
  const nodeId: string = randomUUID();
  const imageId: string = randomUUID();
  const imageVersionId: string = randomUUID();
  const networkProfileId: string = randomUUID();
  const networkRevisionId: string = randomUUID();
  const artifactId: string = randomUUID();
  const childArtifactId: string = randomUUID();
  const hyperv = await seedConnection(db, "hyperv", "test-host-namespace", now);
  const capability: string = JSON.stringify({
    admissionMode: "constant_online_manual_inventory",
    expiresAt: new Date(now + 120_000).toISOString(),
  });
  const ubuntuRequirements: string = JSON.stringify({
    bootstrap: {
      mechanism: HYPERV_UBUNTU_PLATFORM_BOOTSTRAP,
      contractVersion: "1",
      identityReset: true,
    },
  });
  await db.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,'fixture','human','admin',?,?,?,?)",
      params: [
        actor,
        JSON.stringify({
          imageIds: "all",
          nodeIds: "all",
          networkProfileIds: "all",
          storageProfileIds: "all",
        }),
        JSON.stringify({
          maxQueuedTickets: 10,
          maxActiveTickets: 10,
          maxLeaseTtlSeconds: 600,
          maxLifetimeSeconds: 900,
          maxResources: {
            cpuMillis: 8_000,
            memoryMiB: 8192,
            scratchMiB: 32_768,
          },
          defaultExpiryPolicyId: randomUUID(),
        }),
        now,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      params: [
        randomUUID(),
        actor,
        token.slice(0, 12),
        createHash("sha256").update(token).digest("hex"),
        JSON.stringify(roleScopes("admin")),
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
      params: [installationId, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO platform_network_deny_revisions(id,revision,management_deny_rules_json,reason,created_by_consumer_id,created_at_ms) VALUES(?,1,'[]','fixture',?,?)",
      params: [randomUUID(), actor, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO machines(id,name,usage_mode,host_os,architecture,admission,observed_power,created_at_ms,updated_at_ms) VALUES(?,'fixture Win','dedicated','windows','amd64','enabled','on',?,?)",
      params: [machineId, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,12000,24576,80000,?,?)",
      params: [rootPoolId, machineId, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,config_json,observed_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,'fixture Hyper-V','hyperv',?,?,?,'enabled','healthy',?,'{\"executionMode\":\"hyperv\"}',?,?,?)",
      params: [
        nodeId,
        machineId,
        hyperv.connectionId,
        hyperv.runtimeId,
        rootPoolId,
        capability,
        now,
        now,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profiles(id,name,created_at_ms) VALUES(?,'fixture NAT',?)",
      params: [networkProfileId, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) VALUES(?,?,1,'{}',?)",
      params: [networkRevisionId, networkProfileId, now],
    },
    {
      kind: "run",
      sql: "UPDATE network_profiles SET current_revision_id=? WHERE id=?",
      params: [networkRevisionId, networkProfileId],
    },
    {
      kind: "run",
      sql: "INSERT INTO images(id,name,created_at_ms) VALUES(?,'fixture Ubuntu',?)",
      params: [imageId, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_versions(id,image_id,version,manifest_json,created_at_ms,updated_at_ms) VALUES(?,?,'1','{}',?,?)",
      params: [imageVersionId, imageId, now, now],
    },
    {
      kind: "run",
      sql: 'INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms) VALUES(?,?,\'hyperv\',\'vm\',\'amd64\',\'linux\',\'fixture-ubuntu\',?,2000,2048,4096,?,\'{"accessProtocols":["ssh"],"ports":[22],"account":"fixture","allowedSourceCidrs":[],"discovery":"guest_ipv4","readiness":"authenticated_ssh"}\',?)',
      params: [
        artifactId,
        imageVersionId,
        `sha256:${"a".repeat(64)}`,
        ubuntuRequirements,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) VALUES(?,?,'docker','container','amd64','linux','fixture-worker',?,1000,1024,256,'{}',?)",
      params: [
        childArtifactId,
        imageVersionId,
        `sha256:${"b".repeat(64)}`,
        now,
      ],
    },
    {
      kind: "run",
      sql: "UPDATE system_maintenance SET disk_state='healthy' WHERE singleton=1",
    },
  ]);
  return {
    actor,
    token,
    installationId,
    machineId,
    rootPoolId,
    nodeId,
    imageVersionId,
    networkProfileId,
    networkRevisionId,
    childArtifactId,
  };
}

it("excludes Hyper-V candidates at the exact Capacity observation deadline and before observation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-freshness-"));
  const db = await openStorage(directory);
  try {
    const fixture = await seedInventory(db);
    const request: HyperVUbuntuRequest = {
      nodeId: fixture.nodeId,
      imageVersionId: fixture.imageVersionId,
      networkProfileId: fixture.networkProfileId,
      capacity: { cpuMillis: 6_000, memoryMiB: 8_192, scratchMiB: 32_768 },
    };
    const observation = await db.get<{ observed_at_ms: bigint }>(
      "SELECT observed_at_ms FROM nodes WHERE id=?",
      [fixture.nodeId],
    );
    const observedAt = Number(observation?.observed_at_ms);
    const deadline = observedAt + NODE_OBSERVATION_MAX_AGE_MS;
    const store = new SQLiteHyperVUbuntuStore(db);
    expect(await store.candidates(request, observedAt - 1)).toEqual([]);
    expect(await store.candidates(request, deadline - 1)).toHaveLength(1);
    expect(await store.candidates(request, deadline)).toEqual([]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("settles a managed Hyper-V Ubuntu through the SDK and charges a Docker claim only to the child pool", async () => {
  const dir: string = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-ubuntu-"));
  const db: Storage = await openStorageForWriteLockTest(dir);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const fixture = await seedInventory(db);
  const engineId: string = "guest-fixture-engine";
  const native = syntheticHyperV(engineId);
  native.guestAddress("192.0.2.10");
  const probe = mockVerifiedGuestDocker(db, engineId);
  try {
    const { masterKeyFile, secrets } = await seedGuestDockerCredentials(
      db,
      dir,
      fixture.nodeId,
      "secret:" + "a".repeat(32),
    );
    app = await buildApp(
      loadConfig({
        DATA_DIR: dir,
        LOG_LEVEL: "error",
        HOST: "127.0.0.1",
        COOKIE_SECURE: "false",
        EXECUTION_MODE: "registered",
        HITCHLET_SECRET_KEY_FILE: masterKeyFile,
      }),
      { storage: db, secrets },
    );
    const worker = createOperationWorker({
      storage: db,
      execution: native.provider,
      installationId: fixture.installationId,
      enabledExecutionMode: ["hyperv", "docker"],
    });
    const url: string = await app.listen({ host: "127.0.0.1", port: 0 });
    const sdk: HitchletClient = new HitchletClient(url, {
      auth: { kind: "bearer", token: fixture.token },
    });
    const narrowedToken: string = "hcl_" + "n".repeat(43);
    await db.run(
      "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      [
        randomUUID(),
        fixture.actor,
        narrowedToken.slice(0, 12),
        createHash("sha256").update(narrowedToken).digest("hex"),
        JSON.stringify(["tickets:read"]),
        Date.now(),
      ],
    );
    const narrowed = new HitchletClient(url, {
      auth: { kind: "bearer", token: narrowedToken },
    });
    const allocationId: string = randomUUID();
    const request: HyperVUbuntuRequest = {
      nodeId: fixture.nodeId,
      imageVersionId: fixture.imageVersionId,
      networkProfileId: fixture.networkProfileId,
      capacity: { cpuMillis: 6_000, memoryMiB: 8_192, scratchMiB: 32_768 },
    };
    const [first, replay] = await Promise.all([
      sdk.admin.prepareHyperVUbuntu(allocationId, request),
      sdk.admin.prepareHyperVUbuntu(allocationId, request),
    ]);
    expect(first).toEqual(replay);
    if (!first.ticketId || !first.leaseId)
      throw new Error("Expected Hitchlet to own a Ticket and Lease");
    const contracts = new SQLiteHitchletTicketLedger(db);
    expect(await contracts.read(first.ticketId)).toMatchObject({
      status: "offered",
    });
    expect(
      await db.get("SELECT consumer_id,phase,version FROM tickets WHERE id=?", [
        first.ticketId,
      ]),
    ).toEqual({
      consumer_id: HITCHLET_PLATFORM_CONSUMER_ID,
      phase: "reserved",
      version: 2n,
    });
    expect(
      await db.get("SELECT ticket_id,state FROM leases WHERE id=?", [
        first.leaseId,
      ]),
    ).toEqual({ ticket_id: first.ticketId, state: "pending" });
    expect(first).toMatchObject({
      allocationId,
      phase: "preparing",
      rootPoolId: fixture.rootPoolId,
      rootClaim: request.capacity,
      guest: null,
      docker: null,
    });
    expect(await sdk.environments.list()).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(
      (await sdk.environments.list({ scope: "managed" })).items,
    ).toMatchObject([
      {
        id: allocationId,
        kind: "infrastructure",
        ticketId: first.ticketId,
        ticketConsumerId: HITCHLET_PLATFORM_CONSUMER_ID,
        poolId: fixture.rootPoolId,
        resources: { request: request.capacity },
        observedState: "unknown",
        latestOperation: { id: first.provisionOperationId, state: "planned" },
      },
    ]);
    await expect(
      narrowed.environments.list({ scope: "managed" }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(narrowed.environments.get(allocationId)).rejects.toMatchObject(
      { statusCode: 404 },
    );
    await expect(
      sdk.admin.prepareHyperVUbuntu(allocationId, {
        ...request,
        capacity: { ...request.capacity, cpuMillis: 5_000 },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      sdk.admin.prepareHyperVUbuntu(randomUUID(), {
        ...request,
        capacity: { ...request.capacity, cpuMillis: 7_000 },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    const claimsSql: string =
      "SELECT pool_id,component,state,cpu_millis,memory_mib,scratch_mib FROM capacity_claims WHERE allocation_id=? ORDER BY component";
    expect(await db.all(claimsSql, [allocationId])).toEqual([
      {
        pool_id: fixture.rootPoolId,
        component: "combined",
        state: "reserved",
        cpu_millis: 6_000n,
        memory_mib: 8_192n,
        scratch_mib: 32_768n,
      },
    ]);
    expect(await worker.run(first.provisionOperationId)).toBe(true);
    const running = await sdk.admin.hyperVUbuntu(allocationId);
    const provision = await db.get<{ state: string; result_json: string }>(
      "SELECT state,result_json FROM operations WHERE id=?",
      [first.provisionOperationId],
    );
    expect(
      running,
      JSON.stringify({ provision, nativeActions: native.actions }),
    ).toMatchObject({
      phase: "running",
      guest: {
        vmId: native.vmId,
        guestSystemUuid: native.guestSystemUuid,
        engineId,
      },
      docker: null,
    });
    expect(native.actions).toEqual(["create"]);
    expect(await contracts.read(first.ticketId)).toMatchObject({
      status: "offered",
    });
    expect(
      await db.get("SELECT state,claimed_at_ms FROM leases WHERE id=?", [
        first.leaseId,
      ]),
    ).toEqual({ state: "active", claimed_at_ms: null });
    const leases = createLeaseService(db);
    await createConsumerTicketLifecycle(db, leases).reconcile();
    expect(await leases.reconcilePending()).toBe(1);
    expect(
      await db.get(
        "SELECT state,is_initial_claim FROM lease_renewals WHERE lease_id=?",
        [first.leaseId],
      ),
    ).toEqual({ state: "confirmed", is_initial_claim: 1n });
    expect(
      await db.all(
        "SELECT state FROM capacity_claims WHERE allocation_id=? ORDER BY component",
        [allocationId],
      ),
    ).toEqual([{ state: "committed" }]);
    expect(await contracts.read(first.ticketId)).toMatchObject({
      status: "active",
    });
    const platformLease = await db.get(
      "SELECT id,state,claimed_at_ms FROM leases WHERE allocation_id=?",
      [allocationId],
    );
    expect(platformLease).toMatchObject({
      id: first.leaseId,
      state: "active",
      claimed_at_ms: expect.any(BigInt),
    });
    await expect(sdk.tickets.get(first.ticketId)).rejects.toMatchObject({
      statusCode: 404,
    });

    const reserve = { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1_024 };
    const attach = { name: "guest Docker", reserve };
    expect(() =>
      sdk.admin.attachHyperVUbuntuDocker(allocationId, {
        ...attach,
        connectionId: randomUUID(),
      } as typeof attach),
    ).toThrow(/connectionId/);
    for (const [state, reason, reportedEngineId] of [
      ["stopped", "native_vm_not_running"],
      ["absent", "native_vm_missing"],
      ["unknown", "native_inventory_incomplete"],
      ["running", "native_guest_identity_changed", "replacement-engine"],
    ] as const) {
      native.observe(state, reportedEngineId);
      await makeAuditDue(db, first.provisionOperationId);
      await worker.reconcile();
      expect(await sdk.admin.hyperVUbuntu(allocationId)).toMatchObject({
        phase: "blocked",
        provisionDiagnostic: reason,
        rootClaim: request.capacity,
        docker: null,
      });
      await expect(
        sdk.admin.attachHyperVUbuntuDocker(allocationId, attach),
      ).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(native.actions).toEqual(["create"]);
    native.observe("running");
    await makeAuditDue(db, first.provisionOperationId);
    await worker.reconcile();
    expect(await sdk.admin.hyperVUbuntu(allocationId)).toMatchObject({
      phase: "running",
      provisionDiagnostic: null,
    });
    const [attached, duplicate] = await Promise.all([
      sdk.admin.attachHyperVUbuntuDocker(allocationId, attach),
      sdk.admin.attachHyperVUbuntuDocker(allocationId, attach),
    ]);
    expect(attached).toEqual(duplicate);
    expect(attached.docker).toMatchObject({
      total: { cpuMillis: 4_000, memoryMiB: 6_144, scratchMiB: 32_768 },
      reserve,
      inUse: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
    });
    const child = attached.docker;
    if (!child) throw new Error("Expected the child capacity pool");
    const docker = await db.get<{ runtimeId: string }>(
      "SELECT runtime_identity_id AS runtimeId FROM nodes WHERE id=?",
      [child.nodeId],
    );
    if (!docker) throw new Error("Expected the child Engine identity");
    expect(
      await db.get(
        "SELECT count(*) AS n FROM capacity_pools WHERE parent_allocation_id=?",
        [allocationId],
      ),
    ).toEqual({ n: 1n });

    // Both image validation and Ticket placement use this fact-and-time fence.
    // Keep the Node admissible so the only changed fact is the parent's Lease cutoff.
    const leaseBefore = await db.get<{ expires_at_ms: bigint }>(
      "SELECT expires_at_ms FROM leases WHERE id=?",
      [first.leaseId],
    );
    if (!leaseBefore) throw new Error("Expected platform Lease");
    const cutoff: number = Date.now() + 700;
    await db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE nodes SET admission='enabled',observed_health='healthy',observed_at_ms=?,capabilities_json=? WHERE id=?",
        params: [
          Date.now(),
          JSON.stringify({
            admissionMode: "constant_online_manual_inventory",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          child.nodeId,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE leases SET expires_at_ms=? WHERE id=?",
        params: [cutoff, first.leaseId],
      },
    ]);
    const admission = await prepareMachineAdmission(
      db,
      fixture.machineId,
      child.nodeId,
      reserve,
      Date.now(),
    );
    const blocker = new Database(join(dir, "hitchlet.sqlite"), {
      fileMustExist: true,
    });
    try {
      blocker.exec("BEGIN IMMEDIATE");
      const attempted = Promise.allSettled([
        db.batchTransaction([
          admission,
          {
            kind: "run",
            sql: "UPDATE nodes SET name='should-roll-back' WHERE id=?",
            params: [child.nodeId],
          },
        ]),
      ]);
      await delay(Math.max(0, cutoff - Date.now()) + 20);
      blocker.exec("ROLLBACK");
      expect(await attempted).toMatchObject([
        { status: "rejected", reason: { code: "STORAGE_CAS_FAILED" } },
      ]);
      await expect(
        prepareMachineAdmission(
          db,
          fixture.machineId,
          child.nodeId,
          reserve,
          Date.now(),
        ),
      ).rejects.toMatchObject({
        code: "STORAGE_CAS_FAILED",
        message: expect.stringContaining("Backing Lease"),
      });
      expect(
        await db.get("SELECT name,admission FROM nodes WHERE id=?", [
          child.nodeId,
        ]),
      ).toEqual({ name: attach.name, admission: "enabled" });
    } finally {
      if (blocker.inTransaction) blocker.exec("ROLLBACK");
      blocker.close();
      await db.run("UPDATE leases SET expires_at_ms=? WHERE id=?", [
        leaseBefore.expires_at_ms,
        first.leaseId,
      ]);
    }

    // Represent one already admitted tenant in SQLite. Its native Docker work is outside this control-plane fixture.
    const childTicket: string = randomUUID();
    const childAllocation: string = randomUUID();
    const claimId: string = randomUUID();
    const now: number = Date.now();
    await db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE nodes SET admission='enabled' WHERE id=?",
        params: [child.nodeId],
      },
      {
        kind: "run",
        sql: "INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,phase,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,created_at_ms,updated_at_ms,queue_deadline_ms) VALUES(?,?,?,?,'reserved','{}',?,'{}',1000,1024,256,?,?,?)",
        params: [
          childTicket,
          fixture.actor,
          fixture.imageVersionId,
          fixture.networkRevisionId,
          "a".repeat(64),
          now,
          now,
          now + 60_000,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO allocations(id,purpose,ticket_id,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,resource_contract_json,ownership_json,created_at_ms,updated_at_ms) VALUES(?,'tenant',?,?,?,?,?,1,'present','{}','{}',?,?)",
        params: [
          childAllocation,
          childTicket,
          fixture.machineId,
          child.nodeId,
          docker.runtimeId,
          fixture.childArtifactId,
          now,
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,?,'combined','committed',1000,1024,256,?,?)",
        params: [claimId, childAllocation, child.poolId, now, now],
      },
    ]);
    const machines = await sdk.admin.machines();
    const topology = machines.find(
      (machine) => machine.machineId === fixture.machineId,
    )?.dependencyTree;
    expect(topology).toBeDefined();
    expect(
      topology?.find((row) => row.id === fixture.machineId)?.runtime,
    ).toEqual({
      kind: "os",
      os: "windows",
      architecture: "amd64",
    });
    expect(topology?.find((row) => row.id === fixture.nodeId)?.runtime).toEqual(
      {
        kind: "virtual-machine-engine",
        provider: "hyperv",
        connection: "verified",
      },
    );
    expect(topology?.find((row) => row.id === allocationId)?.runtime).toEqual({
      kind: "os",
      os: "linux",
      architecture: "amd64",
      release: "Ubuntu 24.04 LTS",
    });
    expect(topology?.find((row) => row.id === child.nodeId)?.runtime).toEqual({
      kind: "docker-engine",
      provider: "docker",
      connection: "verified",
      version: "29.1.3",
    });
    expect(topology?.find((row) => row.id === childAllocation)).toMatchObject({
      kind: "allocation",
      parentKey: `node:${child.nodeId}`,
    });
    expect(
      topology?.find((row) => row.id === childAllocation)?.runtime,
    ).toBeUndefined();
    const reservedEnvironment = await sdk.environments.get(childAllocation);
    expect(reservedEnvironment).toMatchObject({
      id: childAllocation,
      ticketId: childTicket,
      environmentType: "container",
      nodeId: child.nodeId,
      poolId: child.poolId,
      runtimeId: docker.runtimeId,
      parentEnvironmentId: allocationId,
      lifecycle: { phase: "preparing", availability: "not_ready" },
    });
    expect(await narrowed.environments.get(childAllocation)).toEqual({
      ...reservedEnvironment,
      poolId: null,
      runtimeId: null,
      parentEnvironmentId: null,
    });
    expect(await narrowed.environments.list()).toEqual({
      items: [],
      nextCursor: null,
    });
    await db.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE tickets SET phase='ready',ready_at_ms=? WHERE id=?",
        params: [now, childTicket],
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET observed_state='running',manifest_id=?,manifest_complete=1 WHERE id=?",
        params: [randomUUID(), childAllocation],
      },
      {
        kind: "run",
        sql: "INSERT INTO leases(id,ticket_id,allocation_id,generation,state,created_at_ms,updated_at_ms,claim_by_ms,claimed_at_ms,expires_at_ms,renew_until_ms) VALUES(?,?,?,1,'active',?,?,?,?,?,?)",
        params: [
          randomUUID(),
          childTicket,
          childAllocation,
          now,
          now,
          now + 30_000,
          now,
          now + 60_000,
          now + 90_000,
        ],
      },
    ]);
    const childEnvironment = await sdk.environments.get(childAllocation);
    expect(childEnvironment.lifecycle).toMatchObject({
      phase: "delivered",
      availability: "available",
    });
    await db.run("UPDATE consumers SET status='disabled' WHERE id=?", [
      fixture.actor,
    ]);
    try {
      const owned = await sdk.environments.get(childAllocation);
      expect(owned).toEqual({
        ...childEnvironment,
        poolId: null,
        runtimeId: null,
        parentEnvironmentId: null,
      });
      expect(await sdk.environments.list()).toEqual({
        items: [owned],
        nextCursor: null,
      });
      await expect(
        sdk.environments.list({ scope: "managed" }),
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(sdk.environments.get(allocationId)).rejects.toMatchObject({
        statusCode: 404,
      });
    } finally {
      await db.run("UPDATE consumers SET status='active' WHERE id=?", [
        fixture.actor,
      ]);
    }
    const viewerId: string = randomUUID();
    const viewerToken: string = "hcl_" + "v".repeat(43);
    const viewerGrants = {
      imageIds: "all",
      nodeIds: [child.nodeId],
      networkProfileIds: [],
      storageProfileIds: [],
    };
    await db.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,'scoped viewer','human','viewer',?,?,?,?)",
        params: [
          viewerId,
          JSON.stringify(viewerGrants),
          JSON.stringify({
            maxQueuedTickets: 10,
            maxActiveTickets: 10,
            maxLeaseTtlSeconds: 600,
            maxLifetimeSeconds: 900,
            maxResources: request.capacity,
            defaultExpiryPolicyId: randomUUID(),
          }),
          now,
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
        params: [
          randomUUID(),
          viewerId,
          viewerToken.slice(0, 12),
          createHash("sha256").update(viewerToken).digest("hex"),
          JSON.stringify(roleScopes("viewer")),
          now,
        ],
      },
    ]);
    const viewer = new HitchletClient(url, {
      auth: { kind: "bearer", token: viewerToken },
    });
    expect(await viewer.environments.get(childAllocation)).toMatchObject({
      id: childAllocation,
      ticketId: childTicket,
      parentEnvironmentId: null,
    });
    expect(await viewer.environments.list()).toEqual({
      items: [],
      nextCursor: null,
    });
    await expect(viewer.environments.get(allocationId)).rejects.toMatchObject({
      statusCode: 404,
    });
    await db.run("UPDATE consumers SET status='disabled' WHERE id=?", [
      viewerId,
    ]);
    await expect(
      viewer.environments.get(childAllocation),
    ).rejects.toMatchObject({ statusCode: 404 });
    await db.run(
      "UPDATE consumers SET status='active',authorization_json=? WHERE id=?",
      [JSON.stringify({ ...viewerGrants, nodeIds: [] }), viewerId],
    );
    await expect(
      viewer.environments.get(childAllocation),
    ).rejects.toMatchObject({ statusCode: 404 });
    const page = await sdk.environments.list({ scope: "managed", limit: 1 });
    expect(page.nextCursor).not.toBeNull();
    const following = await sdk.environments.list({
      scope: "managed",
      cursor: page.nextCursor!,
      limit: 1,
    });
    expect(following.nextCursor).toBeNull();
    expect(
      [...page.items, ...following.items].map((item) => item.id).sort(),
    ).toEqual([allocationId, childAllocation].sort());
    expect(
      await sdk.environments.list({ scope: "managed", filter: "vm", limit: 1 }),
    ).toMatchObject({
      items: [{ id: allocationId }],
      nextCursor: null,
    });
    expect(
      await sdk.environments.list({
        scope: "managed",
        filter: "container",
        limit: 1,
      }),
    ).toMatchObject({
      items: [{ id: childAllocation }],
      nextCursor: null,
    });
    expect(await sdk.admin.hyperVUbuntu(allocationId)).toMatchObject({
      rootClaim: request.capacity,
      docker: {
        inUse: { cpuMillis: 1_000, memoryMiB: 1_024, scratchMiB: 256 },
      },
    });
    expect(
      await db.get(
        "SELECT count(*) AS n FROM capacity_claims WHERE pool_id=?",
        [fixture.rootPoolId],
      ),
    ).toEqual({ n: 1n });
    await makeAuditDue(db, first.provisionOperationId);
    const inspecting = Promise.withResolvers<void>();
    const finishInspection = Promise.withResolvers<void>();
    native.observe("absent");
    native.holdObservation(() => {
      inspecting.resolve();
      return finishInspection.promise;
    });
    const pendingAudit: Promise<number> = worker.reconcile();
    try {
      await inspecting.promise;
      const attempts = await Promise.all([
        sdk.admin.releaseHyperVUbuntu(allocationId),
        sdk.admin.releaseHyperVUbuntu(allocationId),
      ]);
      for (const attempt of attempts) {
        expect(attempt).toMatchObject({
          phase: "draining",
          rootClaim: request.capacity,
        });
      }
      expect(await sdk.environments.get(allocationId)).toMatchObject({
        drainRequested: true,
      });
    } finally {
      finishInspection.resolve();
      await pendingAudit;
    }
    expect(
      await db.get("SELECT observed_state FROM allocations WHERE id=?", [
        allocationId,
      ]),
    ).toEqual({ observed_state: "running" });
    expect(
      await db.get("SELECT admission FROM nodes WHERE id=?", [child.nodeId]),
    ).toEqual({ admission: "draining" });
    expect(
      await db.get(
        "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
        [allocationId],
      ),
    ).toBeUndefined();
    await expect(
      db.run(
        "INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,created_at_ms,updated_at_ms) VALUES(?,?,?,'storage','committed',0,0,1,?,?)",
        [randomUUID(), childAllocation, child.poolId, now, now],
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    expect(native.actions).toEqual(["create"]);

    // Supply the synthetic child's absence and retained historical claim, then let the ordinary lane finish the base.
    await db.run(
      "UPDATE capacity_claims SET state='released',released_at_ms=? WHERE id=?",
      [Date.now(), claimId],
    );
    await worker.reconcile();
    expect(await sdk.admin.hyperVUbuntu(allocationId)).toMatchObject({
      phase: "released",
      rootClaim: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
      docker: { inUse: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 } },
    });
    expect(
      await db.get("SELECT admission FROM nodes WHERE id=?", [child.nodeId]),
    ).toEqual({ admission: "disabled" });
    expect(
      await db.get(
        "SELECT count(*) AS n FROM capacity_claims WHERE allocation_id=? AND state='released'",
        [allocationId],
      ),
    ).toEqual({ n: 1n });
    expect(native.actions).toEqual(["create", "stop", "destroy"]);
    await worker.reconcileExpiries();
    expect(await contracts.read(first.ticketId)).toMatchObject({
      status: "settled",
      settlement: { kind: "recalled" },
    });
    expect(
      await db.get("SELECT phase,terminal_reason FROM tickets WHERE id=?", [
        first.ticketId,
      ]),
    ).toEqual({ phase: "released", terminal_reason: "consumer_release" });
    expect(
      await db.get("SELECT state FROM leases WHERE id=?", [first.leaseId]),
    ).toEqual({ state: "revoked" });
    expect(await sdk.admin.releaseHyperVUbuntu(allocationId)).toMatchObject({
      phase: "released",
    });
    expect(await sdk.environments.get(allocationId)).toMatchObject({
      id: allocationId,
      desiredState: "absent",
      observedState: "absent",
      cleanupStatus: "complete",
    });
    expect(
      await sdk.environments.list({
        scope: "managed",
        filter: "active",
        limit: 1,
      }),
    ).toMatchObject({
      items: [{ id: childAllocation }],
      nextCursor: null,
    });
  } finally {
    probe.mockRestore();
    await app?.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it("recovers the child claim after exact native VM absence and separate storage and access verification", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-hyperv-retire-"));
  const db = await openStorage(dir);
  const engineId = "retired-guest-engine";
  const native = syntheticHyperV(engineId);
  native.guestAddress("192.0.2.10");
  const probe = mockVerifiedGuestDocker(db, engineId);
  const ssh = new HostEnrollmentSshConnection();
  const hostKey = createEd25519Fixture().publicKey;
  const { privateKey } = createEd25519Fixture();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const fixture = await seedInventory(db);
    const keyRef = "secret:" + "a".repeat(32);
    const { masterKeyFile, secrets } = await seedGuestDockerCredentials(
      db,
      dir,
      fixture.nodeId,
      keyRef,
    );
    await secrets.getOrCreate(keyRef, () => privateKey);
    await db.run(
      "UPDATE nodes SET config_json=json_set(config_json,'$.runtimeProfile.infrastructureGuest.hostPublicKey',?) WHERE id=?",
      [hostKey, fixture.nodeId],
    );
    app = await buildApp(
      loadConfig({
        DATA_DIR: dir,
        LOG_LEVEL: "error",
        HOST: "127.0.0.1",
        EXECUTION_MODE: "registered",
        HITCHLET_SECRET_KEY_FILE: masterKeyFile,
      }),
      { storage: db, secrets },
    );
    const sdk = new HitchletClient(
      await app.listen({ host: "127.0.0.1", port: 0 }),
      {
        auth: { kind: "bearer", token: fixture.token },
      },
    );
    const worker = createOperationWorker({
      storage: db,
      execution: native.provider,
      installationId: fixture.installationId,
      enabledExecutionMode: ["hyperv", "docker"],
    });
    const vm = randomUUID();
    const prepared = await sdk.admin.prepareHyperVUbuntu(vm, {
      nodeId: fixture.nodeId,
      imageVersionId: fixture.imageVersionId,
      networkProfileId: fixture.networkProfileId,
      capacity: { cpuMillis: 6_000, memoryMiB: 8_192, scratchMiB: 32_768 },
    });
    expect(await worker.run(prepared.provisionOperationId)).toBe(true);
    const leases = createLeaseService(db);
    await createConsumerTicketLifecycle(db, leases).reconcile();
    await leases.reconcilePending();
    await makeAuditDue(db, prepared.provisionOperationId);
    await worker.reconcile();
    const guest = (
      await sdk.admin.attachHyperVUbuntuDocker(vm, {
        name: "guest Docker",
        reserve: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1_024 },
      })
    ).docker;
    if (!guest) throw new Error("Missing verified child Engine");

    const nestedEngine = await seedConnection(
      db,
      "hyperv",
      randomUUID(),
      Date.now(),
    );
    const nestedNode = randomUUID();
    await db.run(
      "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id) VALUES(?,?,'Nested VM Engine','hyperv',?,?,?)",
      [
        nestedNode,
        fixture.machineId,
        nestedEngine.connectionId,
        nestedEngine.runtimeId,
        guest.poolId,
      ],
    );
    const originalSite = await db.get<{ site_id: string }>(
      "SELECT site_id FROM machines WHERE id=?",
      [fixture.machineId],
    );
    if (!originalSite) throw new Error("Missing Hyper-V site");
    const matches = await new SQLiteTicketStore(
      db,
      new SQLiteHitchletTicketLedger(db),
    ).schedulingCandidates({
      kind: "vm",
      imageVersion: fixture.imageVersionId,
      providers: ["hyperv"],
      architectures: ["amd64"],
      siteIds: [originalSite.site_id],
      machineIds: [fixture.machineId],
      nodeIds: [fixture.nodeId, nestedNode],
    });
    expect(matches.map((candidate) => candidate.nodeId)).toEqual([
      fixture.nodeId,
    ]);
    await expect(
      db.run(
        "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,ownership_json,created_at_ms) SELECT ?,'infrastructure',machine_id,?,?,image_artifact_id,1,'present','{}',? FROM allocations WHERE id=?",
        [randomUUID(), nestedNode, nestedEngine.runtimeId, Date.now(), vm],
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    const parent = await db.get<{
      connectionId: string;
      revisionId: string;
      namespace: string;
    }>(
      "SELECT c.id AS connectionId,c.current_revision_id AS revisionId,r.native_id AS namespace FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id JOIN runtime_identities r ON r.id=n.runtime_identity_id WHERE n.id=?",
      [fixture.nodeId],
    );
    const docker = await db.get<{ runtimeId: string; revisionId: string }>(
      "SELECT n.runtime_identity_id AS runtimeId,c.current_revision_id AS revisionId FROM nodes n JOIN provider_connections c ON c.id=n.provider_connection_id WHERE n.id=?",
      [guest.nodeId],
    );
    if (!parent || !docker)
      throw new Error("Missing frozen VM or Engine revision");

    const enrollmentId = randomUUID();
    const credential = createHash("sha256").update(randomUUID()).digest("hex");
    const now = Date.now();
    await db.run(
      "INSERT INTO host_enrollments(id,machine_id,host_identity,device_credential_hash,device_last_seen_at_ms) VALUES(?,?,?,?,?)",
      [enrollmentId, fixture.machineId, randomUUID(), credential, now],
    );
    await new SQLiteProviderConnectionStore(db).activateVmDeviceRevision(
      parent.connectionId,
      parent.revisionId,
      enrollmentId,
      { nativeRuntimeNamespaceId: parent.namespace },
    );

    const child = randomUUID(),
      ticket = randomUUID(),
      provision = randomUUID();
    await db.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,phase,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,created_at_ms,updated_at_ms,queue_deadline_ms,ready_at_ms) VALUES(?,?,?,?,'ready','{}',?,'{}',1000,1024,256,?,?,?,?)",
        params: [
          ticket,
          fixture.actor,
          fixture.imageVersionId,
          fixture.networkRevisionId,
          "a".repeat(64),
          now,
          now,
          now + 60_000,
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO allocations(id,purpose,ticket_id,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,observed_state,ownership_json,created_at_ms) VALUES(?,'tenant',?,?,?,?,?,1,'present','running','{}',?)",
        params: [
          child,
          ticket,
          fixture.machineId,
          guest.nodeId,
          docker.runtimeId,
          fixture.childArtifactId,
          now,
        ],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms) VALUES(?,?,?,'committed',1000,1024,256,?)",
        params: [randomUUID(), child, guest.poolId, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,image_artifact_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,a.id,a.runtime_identity_id,?,a.image_artifact_id,1,1,i.controller_epoch,'allocation.provision','create',?,'succeeded',?,json_object('executionMode','docker','purpose',a.purpose),?,?,? FROM allocations a CROSS JOIN installations i WHERE a.id=?",
        params: [
          provision,
          docker.revisionId,
          child + ":create",
          "a".repeat(64),
          now,
          now,
          now,
          child,
        ],
      },
    ]);

    expect(
      await sdk.admin.inventory.retireHost(fixture.machineId, "force"),
    ).toMatchObject({ state: "retired", pendingAllocations: 2 });
    const retirement = new SQLiteHostRetirementStore(db);
    const pending = () =>
      db.all<{ id: string; allocationId: string; revision: string }>(
        "SELECT id,allocation_id AS allocationId,connection_revision_id AS revision FROM operations WHERE kind='allocation.cleanup' AND allocation_id IN (?,?)",
        [vm, child],
      );
    await retirement.resumeRecoveredNativeCleanup(Date.now());
    expect(await pending()).toEqual([]);

    const bindings = new SQLiteRuntimeBindings(db);
    expect(await bindings.dockerSshRevision(docker.revisionId)).toBeUndefined();
    const restored = Date.now() + 1000;
    const enrollment = new SQLiteHostEnrollmentStore(db);
    expect(
      await enrollment.syncDevice(enrollmentId, credential, restored),
    ).toMatchObject({ cleanupOnly: true });
    const archived = await db.get<{ retiredAt: bigint }>(
      "SELECT retired_at_ms AS retiredAt FROM host_retirements WHERE machine_id=?",
      [fixture.machineId],
    );
    if (!archived) throw new Error("Missing retirement record");
    const recoveryAt = Number(archived.retiredAt);
    await retirement.resumeRecoveredNativeCleanup(recoveryAt);
    await retirement.resumeRecoveredNativeCleanup(recoveryAt);
    expect(await pending()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          allocationId: vm,
          revision: parent.revisionId,
        }),
        expect.objectContaining({
          allocationId: child,
          revision: docker.revisionId,
        }),
      ]),
    );
    const scheduled = await pending();
    expect(scheduled).toHaveLength(2);
    const parentCleanup = scheduled.find((op) => op.allocationId === vm);
    const childCleanup = scheduled.find((op) => op.allocationId === child);
    if (!parentCleanup || !childCleanup)
      throw new Error("Recovery operation is missing");

    const epochRecord = await db.get<{ controller_epoch: bigint }>(
      "SELECT controller_epoch FROM installations WHERE singleton=1",
    );
    const epoch = Number(epochRecord?.controller_epoch);
    const operations = new SQLiteOperationStore(db, {
      docker: true,
      hyperv: true,
    });
    expect(
      await operations.dueOperations(fixture.installationId, epoch, Date.now()),
    ).toEqual([childCleanup.id]);
    expect(await worker.run(parentCleanup.id)).toBe(false);
    expect(native.actions).toEqual(["create"]);
    expect(
      await bindings.dockerSshRevision(docker.revisionId, true),
    ).toMatchObject({
      guest: { vmId: native.vmId, engineId, guestHost: "192.0.2.10" },
    });

    const token = randomUUID();
    const claimed = await operations.claimOperation({
      operationId: childCleanup.id,
      installationId: fixture.installationId,
      epoch,
      token,
      now: Date.now(),
    });
    if (!claimed) throw new Error("Expected to claim the exact child cleanup");
    const identity = {
      installationId: fixture.installationId,
      allocationId: child,
      runtimeIdentityId: docker.runtimeId,
      connectionRevisionId: docker.revisionId,
      operationId: provision,
      generation: claimed.generation,
      controlVersion: claimed.controlVersion,
      purpose: "tenant" as const,
    };
    const authorization = {
      cleanupOperationId: claimed.id,
      createOperationId: provision,
      ownerToken: token,
      operationVersion: claimed.version,
    };
    expect(
      await bindings.dockerAllocation(identity, undefined),
    ).toBeUndefined();
    expect(
      await bindings.dockerAllocation(identity, {
        ...authorization,
        ownerToken: randomUUID(),
      }),
    ).toBeUndefined();
    expect(
      await bindings.dockerAllocation(identity, authorization),
    ).toMatchObject({
      revisionId: docker.revisionId,
      nativeEngineId: engineId,
      recoveredGuest: true,
    });

    const wrongAddress = "192.0.2.11";
    const newAddress = "192.0.2.12";
    const ethernetMac = "001122334455";
    const reportedVm = {
      id: native.vmId,
      owner: "fixture",
      directory: "C:\\Hitchlet\\fixture",
      configurationPath: "C:\\Hitchlet\\fixture\\image.vmcx",
      diskPaths: [],
      cpus: 6,
      memoryMiB: 8192,
      dynamicMemory: false,
      generation: 2,
      state: "running",
      switchNames: [],
      dynamicMac: false,
      biosUuid: native.guestSystemUuid,
      ethernetMac,
      ipv4: [wrongAddress, newAddress],
    };
    let presence: "present" | "unknown" | "absent" = "present";
    let proveExactVm = false;
    let diskRemains = false;
    let orphanCleanups = 0;
    const forRevision = vi.fn(async () => ({
      async exchangeJson(path: string, data: unknown) {
        expect(path).toBe("/v1/hyperv/actions");
        const { action, requestNonce, installationId, runtimeIdentityId } =
          hyperVRuntimeActionRequestSchema.parse(data);
        if (action.kind === "destroy") {
          expect(action.orphanedVmId).toBe(native.vmId);
          expect(presence).toBe("absent");
          expect(diskRemains).toBe(true);
          diskRemains = false;
          orphanCleanups++;
          return {
            requestNonce,
            installationId,
            runtimeIdentityId,
            result: {
              identity: action.identity,
              presence: "absent",
              bootstrapStatus: "pending",
              inventoryComplete: true,
            },
          };
        }
        if (action.kind !== "inspect")
          throw new Error("Recovery must preserve the original VM");
        expect(action.identity).toMatchObject({
          allocationId: vm,
          connectionRevisionId: parent.revisionId,
        });
        return {
          requestNonce,
          installationId,
          runtimeIdentityId,
          result: {
            identity: action.identity,
            presence: diskRemains ? "unknown" : presence,
            inventoryComplete: diskRemains || presence !== "unknown",
            ...(diskRemains ? { reason: "owned_files_remain" } : {}),
            ...(!diskRemains &&
            presence === "absent" &&
            proveExactVm &&
            action.expectedVmId === native.vmId
              ? { absentVmId: native.vmId }
              : {}),
            bootstrapStatus: "pending",
            ...(presence === "present" ? { vm: reportedVm } : {}),
          },
        };
      },
    }));
    let correctEngine = false;
    const probeGuest = vi.fn(async (input: SshReadinessInput) => {
      expect(input).toMatchObject({
        port: 22,
        username: "platform",
        hostPublicKey: hostKey,
        privateKey,
      });
      return {
        guestSystemUuid: native.guestSystemUuid,
        ethernetMacs: [ethernetMac],
        engineId:
          correctEngine && input.host === newAddress
            ? engineId
            : "different-engine",
      };
    });
    const connections = new DockerSshConnections(
      new SQLiteProviderConnectionStore(db),
      new SQLiteRuntimeBindings(db),
      secrets,
      ssh,
      undefined,
      {
        devices: { forRevision },
        probeGuest,
      },
    );
    const recover = () =>
      connections.forRecoveredGuest(
        docker.revisionId,
        epoch,
        Date.now() + 5_000,
      );
    presence = "unknown";
    await expect(recover()).rejects.toThrow(
      "original Hyper-V Ubuntu guest is unavailable",
    );
    expect(probeGuest).not.toHaveBeenCalled();
    presence = "present";
    reportedVm.id = randomUUID();
    await expect(recover()).rejects.toThrow(
      "original Hyper-V Ubuntu guest is unavailable",
    );
    expect(probeGuest).not.toHaveBeenCalled();
    reportedVm.id = native.vmId;
    await expect(recover()).rejects.toThrow(
      "No current Hyper-V guest address verified",
    );
    expect(probeGuest.mock.calls.map(([target]) => target.host)).toEqual([
      wrongAddress,
      newAddress,
    ]);
    probeGuest.mockClear();
    correctEngine = true;
    const recovered = await recover();
    expect(recovered).toMatchObject({
      guestHost: newAddress,
      previousGuestHost: "192.0.2.10",
    });
    expect(forRevision).toHaveBeenLastCalledWith(
      parent.revisionId,
      "hyperv",
      true,
    );
    expect(probeGuest.mock.calls.map(([target]) => target.host)).toEqual([
      wrongAddress,
      newAddress,
    ]);
    const stream = vi
      .spyOn(ssh, "managedLinuxStream")
      .mockRejectedValue(new Error("fixture socket unavailable"));
    await expect(
      recovered.transport.send({
        method: "GET",
        path: "info",
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("fixture socket unavailable");
    expect(stream.mock.calls[0]?.[0]).toEqual({
      host: newAddress,
      port: 22,
      hostKey,
      username: "platform",
    });
    expect(
      await db.get(
        "SELECT endpoint_ref FROM provider_connection_revisions WHERE id=?",
        [docker.revisionId],
      ),
    ).toEqual({ endpoint_ref: "ssh://192.0.2.10:22" });
    const childTicket = await operations.readTicketLifecycle(ticket);
    if (!childTicket) throw new Error("Missing child Ticket");
    expect(
      await db.all(
        "SELECT DISTINCT state FROM capacity_claims WHERE allocation_id IN (?,?)",
        [vm, child],
      ),
    ).toEqual([{ state: "quarantined" }]);

    native.loseVm();
    await db.run("UPDATE allocations SET observed_state='absent' WHERE id=?", [
      vm,
    ]);
    presence = "absent";
    expect(
      await connections.missingGuest(
        docker.revisionId,
        epoch,
        Date.now() + 5000,
      ),
    ).toBeUndefined();
    proveExactVm = true;
    const accessRef = await secrets.put("fixture-access-private-key");
    const storageProfile = randomUUID();
    const storageRevision = randomUUID();
    const sharedGrant = randomUUID();
    const mount = {
      grantId: sharedGrant,
      revisionId: storageRevision,
      authorizedSubpath: "shared",
      approvedSourceRef: "/mnt/work",
      resolvedSourceRef: "/mnt/work/shared",
      protocol: "nfs" as const,
      secretVersionRef: null,
      grantRevision: 1 as const,
      target: "/data",
      mode: "read_only" as const,
      sourceValidationEvidenceId: "fixture-check",
    };
    await db.batchTransaction([
      {
        kind: "run",
        sql: "INSERT INTO storage_profiles(id,name,created_at_ms) VALUES(?,'shared-fixture',?)",
        params: [storageProfile, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO storage_profile_revisions(id,profile_id,revision,kind,config_json,created_at_ms) VALUES(?,?,1,'nfs','{}',?)",
        params: [storageRevision, storageProfile, now],
      },
      {
        kind: "run",
        sql: "INSERT INTO ticket_storage_grants(id,ticket_id,storage_profile_revision_id,authorized_subpath,mount_path,mode,created_at_ms) VALUES(?,?,?,?,?,'read_only',?)",
        params: [
          sharedGrant,
          ticket,
          storageRevision,
          mount.authorizedSubpath,
          mount.target,
          now,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE allocations SET access_secret_ref=? WHERE id=?",
        params: [accessRef, child],
      },
      {
        kind: "run",
        sql: "INSERT INTO managed_resources(id,allocation_id,node_id,generation,kind,provider_id,ownership,ownership_json,cleanup_policy,observed_state,details_json) VALUES(?,?,?,1,'volume',?,'reference','{}','keep','present',?)",
        params: [
          randomUUID(),
          child,
          guest.nodeId,
          "storage:" + sharedGrant,
          JSON.stringify({
            persistent: true,
            source: mount.resolvedSourceRef,
            target: mount.target,
            mode: mount.mode,
          }),
        ],
      },
    ]);
    const plan: ProvisionPlan = {
      identity,
      cleanupAuthorization: authorization,
      executionPhase: "cleanup",
      deadlineMs: Date.now() + 30_000,
      artifact: {
        id: fixture.childArtifactId,
        ref: "fixture-image",
        digest: "sha256:" + "a".repeat(64),
      },
      resources: {
        request: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 256 },
        limit: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 256 },
        scratchEnforcement: "best_effort",
        isolation: "shared_kernel",
        accelerators: [],
      },
      resolved: {
        id: "contract",
        contractHash: "b".repeat(64),
        selectionHash: "c".repeat(64),
        mounts: [mount],
        network: {
          grantId: "network-grant",
          revisionId: fixture.networkRevisionId,
          frozenPlatformDenyRevisionId: "deny",
          platformDenyRevisionId: "deny",
          mode: "isolated_bridge",
          ipv6: "disabled",
          allowedEgress: [],
          allowedIngressSourceCidrs: [],
          managementDenyRules: [],
          enforcement: "docker_bridge",
          verificationRequired: true,
        },
      },
      accessProtocol: "ssh",
      bootstrap: {
        mechanism: "hitchlet-node-ssh-v1",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        allowedSourceCidrs: [],
        discovery: "docker-published-port",
        readiness: "ssh-public-key-authenticated-fingerprint",
      },
    };
    const resources = (["container", "volume", "network_policy"] as const).map(
      (kind): OwnedResource => ({
        id: "fixture-" + kind,
        kind,
        identity,
        contractHash: plan.resolved.contractHash,
        ownership: "owned",
        details: { temporary: true },
        evidence: {
          artifactDigest: plan.artifact.digest,
          resourcesHash: "",
          networkHash: "",
          mountsHash: "",
          accessProtocol: "ssh",
        },
      }),
    );
    const dockerExecution = createDockerExecution(
      new SQLiteRuntimeBindings(db),
      new AccessMaterials(db, secrets),
      secrets,
      epoch,
      connections,
      { lowWaterMiB: 100, reserveMiB: 10 },
    );
    const childPlan = { ...plan, cleanupResources: resources };
    await expect(
      dockerExecution.reconcileMissingParent({
        ...childPlan,
        resolved: { ...plan.resolved, mounts: [] },
      }),
    ).rejects.toThrow("Independent storage grant");
    expect(await secrets.get(accessRef)).toBe("fixture-access-private-key");
    expect(await worker.run(parentCleanup.id)).toBe(false);
    const childLease = randomUUID();
    await db.run(
      "INSERT INTO leases(id,ticket_id,allocation_id,generation,state,created_at_ms,updated_at_ms,claim_by_ms,claimed_at_ms,expires_at_ms,renew_until_ms) VALUES(?,?,?,1,'active',?,?,?,?,?,?)",
      [
        childLease,
        ticket,
        child,
        now,
        now,
        now + 30_000,
        now,
        now + 60_000,
        now + 90_000,
      ],
    );
    await expect(
      dockerExecution.reconcileMissingParent(childPlan),
    ).rejects.toThrow("lease or renewal is still active");
    expect(await secrets.get(accessRef)).toBe("fixture-access-private-key");
    await db.run(
      "UPDATE leases SET state='revoked',revoked_at_ms=? WHERE id=?",
      [now, childLease],
    );
    const noDockerSocket = vi.fn(async (): Promise<never> => {
      throw new Error("Missing VM cleanup cannot dial Docker");
    });
    diskRemains = true;
    const cleanup = await recoverCleanup(
      {
        create: {
          state: "succeeded",
          attemptCount: 1,
          leaseExpiresAtMs: 0,
          hasResolvedContract: true,
        },
      },
      {
        now: Date.now,
        createPlan: async () => plan,
        cleanupPlan: async (cleanupResources) => ({
          ...plan,
          cleanupResources,
        }),
        journaledResources: async () => resources,
        inspect: noDockerSocket,
        revokeStop: noDockerSocket,
        destroy: noDockerSocket,
        recordObserved: noDockerSocket,
        defer: noDockerSocket,
        hasUnknownCreateEffects: async () => false,
        reconcileMissingParent: (target) =>
          dockerExecution.reconcileMissingParent(target),
      },
    );
    expect(cleanup).toMatchObject({
      state: "verified_absent",
      evidence: {
        containment: {
          parentVm: { nativeVmId: native.vmId },
          network: "guest_only",
          storage: { sharedGrantIds: [sharedGrant] },
          authorization: "revoked",
        },
        destructionReceipts: [
          { kind: "container" },
          { kind: "volume" },
          { kind: "network_policy" },
        ],
      },
    });
    if (cleanup.state !== "verified_absent")
      throw new Error("Expected verified child cleanup");
    expect(noDockerSocket).not.toHaveBeenCalled();
    expect(orphanCleanups).toBe(1);
    await expect(secrets.get(accessRef)).rejects.toMatchObject({
      code: "ENOENT",
    });
    const finish = (cleanupEvidence: Readonly<Record<string, unknown>>) =>
      operations.finishCleanup(
        {
          operationId: claimed.id,
          allocationId: child,
          generation: claimed.generation,
          ticketId: ticket,
          token,
          operationVersion: claimed.version,
          controlVersion: claimed.controlVersion,
          cleanupEvidence,
          now: Date.now(),
        },
        {
          ticketId: ticket,
          from: "releasing",
          to: "released",
          expectedVersion: childTicket.version,
          action: TicketLifecycleAction.ConfirmReturn,
        },
      );
    expect(await worker.run(parentCleanup.id)).toBe(false);
    await expect(
      finish({
        ...cleanup.evidence,
        containment: {
          ...cleanup.evidence.containment,
          parentVm: {
            ...cleanup.evidence.containment?.parentVm,
            nativeVmId: randomUUID(),
          },
        },
      }),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    await finish(cleanup.evidence);
    expect(
      await db.get("SELECT state FROM capacity_claims WHERE allocation_id=?", [
        vm,
      ]),
    ).toEqual({ state: "quarantined" });
    expect(
      await db.get(
        "SELECT access_secret_ref AS ref FROM allocations WHERE id=?",
        [child],
      ),
    ).toEqual({ ref: null });
    expect(
      await db.get("SELECT id FROM ticket_storage_grants WHERE id=?", [
        sharedGrant,
      ]),
    ).toEqual({ id: sharedGrant });
    expect(await worker.run(parentCleanup.id)).toBe(true);
    expect(native.actions).toEqual(["create", "stop", "destroy"]);
    expect(
      await db.all(
        "SELECT DISTINCT state FROM capacity_claims WHERE allocation_id IN (?,?)",
        [vm, child],
      ),
    ).toEqual([{ state: "released" }]);
    expect(
      await sdk.admin.inventory.retireHost(fixture.machineId, "force"),
    ).toMatchObject({ pendingAllocations: 0 });
  } finally {
    probe.mockRestore();
    await app?.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

it("ends the original Hitchlet Ticket at lease expiry and closes its native VM", async () => {
  const directory: string = await mkdtemp(
    join(tmpdir(), "hitchlet-platform-expiry-"),
  );
  const db: Storage = await openStorage(directory);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    app = await buildApp(
      loadConfig({
        DATA_DIR: directory,
        LOG_LEVEL: "silent",
        HOST: "127.0.0.1",
        COOKIE_SECURE: "false",
        EXECUTION_MODE: "registered",
        HITCHLET_SECRET_KEY_FILE: join(directory, "fixture-key-reference"),
      }),
      { storage: db },
    );
    const fixture = await seedInventory(db);
    const engineId: string = "guest-expiry-engine";
    const native = syntheticHyperV(engineId);
    let at: number | undefined;
    const worker = createOperationWorker({
      storage: db,
      execution: native.provider,
      installationId: fixture.installationId,
      enabledExecutionMode: "hyperv",
      now: (): number => at ?? Date.now(),
    });
    const sdk: HitchletClient = new HitchletClient(
      await app.listen({ host: "127.0.0.1", port: 0 }),
      { auth: { kind: "bearer", token: fixture.token } },
    );
    const allocationId: string = randomUUID();
    const base = await sdk.admin.prepareHyperVUbuntu(allocationId, {
      nodeId: fixture.nodeId,
      imageVersionId: fixture.imageVersionId,
      networkProfileId: fixture.networkProfileId,
      capacity: { cpuMillis: 6_000, memoryMiB: 8_192, scratchMiB: 32_768 },
      leaseSeconds: 60,
    });
    if (!base.ticketId || !base.leaseId)
      throw new Error("Expected a platform Ticket and Lease");
    expect(await worker.run(base.provisionOperationId)).toBe(true);
    const leases = createLeaseService(db);
    await createConsumerTicketLifecycle(db, leases).reconcile();
    expect(await leases.reconcilePending()).toBe(1);
    const lease = await db.get<{ expires_at_ms: bigint; starts_at_ms: bigint }>(
      "SELECT starts_at_ms,expires_at_ms FROM leases WHERE id=? AND state='active'",
      [base.leaseId],
    );
    if (!lease) throw new Error("Expected a confirmed platform Lease");
    expect(lease.expires_at_ms - lease.starts_at_ms).toBe(60_000n);
    at = Number(lease.expires_at_ms) - 1;
    await worker.reconcileExpiries();
    expect((await sdk.admin.hyperVUbuntu(allocationId)).phase).toBe("running");
    at += 1;
    await worker.reconcileExpiries();
    expect(await sdk.admin.hyperVUbuntu(allocationId)).toMatchObject({
      phase: "draining",
    });
    await worker.reconcile();
    await worker.reconcileExpiries();
    expect(await sdk.admin.hyperVUbuntu(allocationId)).toMatchObject({
      phase: "released",
      rootClaim: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
    });
    expect(
      await db.get("SELECT phase,terminal_reason FROM tickets WHERE id=?", [
        base.ticketId,
      ]),
    ).toEqual({ phase: "released", terminal_reason: "lease_expired" });
    expect(native.actions).toEqual(["create", "stop", "destroy"]);
  } finally {
    await app?.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("uses verified native Docker SSH through the admin SDK", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-guest-ssh-"));
  const db = await openStorage(directory);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const bindings = new SQLiteRuntimeBindings(db);
  const engineId = "guest-ssh-fixture";
  const native = syntheticHyperV(engineId);
  const secretRef = "secret:" + "a".repeat(32);
  const probe = mockVerifiedGuestDocker(db, engineId);
  try {
    const fixture = await seedInventory(db);
    const { masterKeyFile, secrets } = await seedGuestDockerCredentials(
      db,
      directory,
      fixture.nodeId,
      secretRef,
    );
    app = await buildApp(
      loadConfig({
        DATA_DIR: directory,
        LOG_LEVEL: "error",
        EXECUTION_MODE: "registered",
        HITCHLET_SECRET_KEY_FILE: masterKeyFile,
      }),
      { storage: db, secrets },
    );
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const sdk = new HitchletClient(url, {
      auth: { kind: "bearer", token: fixture.token },
    });
    const worker = createOperationWorker({
      storage: db,
      execution: native.provider,
      installationId: fixture.installationId,
      enabledExecutionMode: ["hyperv", "docker"],
    });
    const id = randomUUID();
    const parent = await sdk.admin.prepareHyperVUbuntu(id, {
      nodeId: fixture.nodeId,
      imageVersionId: fixture.imageVersionId,
      networkProfileId: fixture.networkProfileId,
      capacity: { cpuMillis: 6_000, memoryMiB: 8_192, scratchMiB: 32_768 },
    });
    await worker.reconcile();
    const leases = createLeaseService(db);
    await createConsumerTicketLifecycle(db, leases).reconcile();
    await leases.reconcilePending();
    expect(await bindings.hyperVGuestDockerTarget(id)).toBeUndefined();

    native.guestAddress("192.0.2.10");
    await makeAuditDue(db, parent.provisionOperationId);
    await worker.reconcile();
    expect(await bindings.hyperVGuestDockerTarget(id)).toMatchObject({
      guestHost: "192.0.2.10",
    });
    native.observe("running", "unrelated-engine");
    native.guestAddress("192.0.2.99");
    await makeAuditDue(db, parent.provisionOperationId);
    await worker.reconcile();
    expect(await bindings.hyperVGuestDockerTarget(id)).toMatchObject({
      guestHost: "192.0.2.10",
    });
    native.observe("running");
    native.guestAddress("192.0.2.11");
    await makeAuditDue(db, parent.provisionOperationId);
    await worker.reconcile();
    expect(await bindings.hyperVGuestDockerTarget(id)).toMatchObject({
      guestHost: "192.0.2.11",
    });

    const reserve = { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1_024 };
    const input = { name: "verified guest Docker", reserve };
    const connections = async () =>
      db.all<{ id: string; current_revision_id: string }>(
        "SELECT c.id,c.current_revision_id FROM provider_connections c JOIN runtime_identities i ON i.id=c.runtime_identity_id WHERE i.native_id=?",
        [engineId],
      );
    await expect(
      sdk.admin.attachHyperVUbuntuDocker(id, {
        ...input,
        reserve: { ...reserve, cpuMillis: 8_000 },
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await connections()).toEqual([]);

    // A changed address makes a proof stale after the provider returns, before the write lock commits.
    const discover = probe.getMockImplementation()!;
    const leaseBefore = await db.get<{ expires_at_ms: bigint }>(
      "SELECT expires_at_ms FROM leases WHERE id=?",
      [parent.leaseId],
    );
    if (!leaseBefore) throw Error("Missing parent Lease");
    probe.mockImplementationOnce(async function (
      this: DockerSshConnections,
      allocationId,
    ) {
      const proof = await discover.call(this, allocationId);
      await db.run("UPDATE leases SET expires_at_ms=? WHERE id=?", [
        Date.now() - 1,
        parent.leaseId,
      ]);
      return proof;
    });
    await expect(
      sdk.admin.attachHyperVUbuntuDocker(id, input),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await connections()).toEqual([]);
    await db.run("UPDATE leases SET expires_at_ms=? WHERE id=?", [
      leaseBefore.expires_at_ms,
      parent.leaseId,
    ]);
    probe.mockImplementationOnce(async function (
      this: DockerSshConnections,
      allocationId,
    ) {
      const proof = await discover.call(this, allocationId);
      if (!proof) throw Error("Missing synthetic guest proof");
      native.guestAddress("192.0.2.12");
      await makeAuditDue(db, parent.provisionOperationId);
      await worker.reconcile();
      return proof;
    });
    await expect(
      sdk.admin.attachHyperVUbuntuDocker(id, input),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await connections()).toEqual([]);
    expect(
      await db.get(
        "SELECT id FROM capacity_pools WHERE parent_allocation_id=?",
        [id],
      ),
    ).toBeUndefined();
    const [first, replay] = await Promise.all([
      sdk.admin.attachHyperVUbuntuDocker(id, input),
      sdk.admin.attachHyperVUbuntuDocker(id, input),
    ]);
    expect(first.docker).toEqual(replay.docker);
    expect((await connections()).length).toBe(1);
    const active = (await connections())[0]!;
    expect(
      await bindings.dockerSshRevision(active.current_revision_id),
    ).toMatchObject({
      guest: { vmId: native.vmId, engineId, guestHost: "192.0.2.12" },
    });

    await sdk.admin.releaseHyperVUbuntu(id);
    await worker.reconcile();
    expect((await sdk.admin.hyperVUbuntu(id)).phase).toBe("released");
    const backup = join(directory, "drained.sqlite");
    const destination = join(directory, "restored");
    await db.backup(backup);
    await restoreLedger(
      { backupFile: backup, destination, oldControllerStopped: true },
      LocalSecretStore.open,
    );
    const restored = await openStorage(destination);
    try {
      const activeProvider = vi.fn(async () => undefined);
      const runtime = vi.fn(async () => ({
        controllerEpoch: 1,
        unknownResources: 0,
      }));
      await acceptRecoveryControls(
        new SQLiteRecoveryStore(restored),
        { oldControllerStopped: true, connections: [], runtimes: [] },
        {
          provider: activeProvider,
          runtime,
        },
      );
      expect(activeProvider).not.toHaveBeenCalled();
      expect(runtime).not.toHaveBeenCalled();
      expect(
        await restored.get(
          "SELECT count(*) AS n FROM provider_connection_revisions WHERE id=?",
          [active.current_revision_id],
        ),
      ).toEqual({ n: 1n });
    } finally {
      await restored.close();
    }
  } finally {
    probe.mockRestore();
    await app?.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
