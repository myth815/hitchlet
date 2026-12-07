import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HYPERV_UBUNTU_PLATFORM_BOOTSTRAP,
  type HyperVUbuntuRequest,
} from "@hitchlet/contracts/admin";
import { HitchletClient } from "@hitchlet/sdk";
import { NODE_OBSERVATION_MAX_AGE_MS } from "@hitchlet/capacity";
import { SQLiteHyperVUbuntuStore } from "@hitchlet/sqlite/execution";
import { expect, it } from "vitest";
import { buildApp } from "../dist/bootstrap/app.js";
import { createOperationWorker } from "../dist/bootstrap/providers/operation-worker.js";
import { loadConfig } from "../dist/bootstrap/config.js";
import { resourceManifest } from "@hitchlet/environments";
import { roleScopes } from "@hitchlet/access";
import type {
  ExecutionPort,
  Inspection,
  OwnedResource,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { openStorage, type Storage } from "@hitchlet/sqlite";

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
      expect(plan.identity.purpose).toBe("infrastructure");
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
          infrastructure: { vmId, guestSystemUuid, engineId: observedEngineId },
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

/** Seeds one already discovered runtime and its verified, active connection. */
async function seedConnection(
  db: Storage,
  kind: "hyperv" | "portainer",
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
      sql: "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'fixture','1',?,?,?,?)",
      params: [
        revisionId,
        connectionId,
        runtimeId,
        now,
        JSON.stringify({
          os: "linux",
          architecture: "amd64",
          cpuCount: 4,
          memoryBytes: 6 * 1024 ** 3,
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
      sql: "INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,artifact_ref,content_digest,minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,access_recipe_json,created_at_ms) VALUES(?,?,'portainer','container','amd64','linux','fixture-worker',?,1000,1024,256,'{}',?)",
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
  const db: Storage = await openStorage(dir);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    app = await buildApp(
      loadConfig({
        DATA_DIR: dir,
        LOG_LEVEL: "silent",
        HOST: "127.0.0.1",
        COOKIE_SECURE: "false",
        EXECUTION_MODE: "registered",
        HITCHLET_SECRET_KEY_FILE: join(dir, "fixture-key-reference"),
      }),
      { storage: db },
    );
    const fixture = await seedInventory(db);
    const engineId: string = "guest-fixture-engine";
    const native = syntheticHyperV(engineId);
    const worker = createOperationWorker({
      storage: db,
      execution: native.provider,
      installationId: fixture.installationId,
      enabledExecutionMode: ["hyperv", "portainer"],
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
        ticketId: null,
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
        component: "runtime",
        state: "reserved",
        cpu_millis: 6_000n,
        memory_mib: 8_192n,
        scratch_mib: 0n,
      },
      {
        pool_id: fixture.rootPoolId,
        component: "storage",
        state: "reserved",
        cpu_millis: 0n,
        memory_mib: 0n,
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
    expect(
      await db.all(
        "SELECT state FROM capacity_claims WHERE allocation_id=? ORDER BY component",
        [allocationId],
      ),
    ).toEqual([{ state: "committed" }, { state: "committed" }]);
    expect(
      await db.get("SELECT count(*) AS n FROM leases WHERE allocation_id=?", [
        allocationId,
      ]),
    ).toEqual({ n: 0n });

    const reserve = { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1_024 };
    const wrong = await seedConnection(
      db,
      "portainer",
      "different-engine",
      Date.now(),
    );
    await expect(
      sdk.admin.attachHyperVUbuntuDocker(allocationId, {
        connectionId: wrong.connectionId,
        name: "guest Docker",
        reserve,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await db.get(
        "SELECT count(*) AS n FROM capacity_pools WHERE parent_allocation_id=?",
        [allocationId],
      ),
    ).toEqual({ n: 0n });
    const docker = await seedConnection(db, "portainer", engineId, Date.now());
    const attach = {
      connectionId: docker.connectionId,
      name: "guest Docker",
      reserve,
    };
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
    expect(
      await db.get(
        "SELECT count(*) AS n FROM capacity_pools WHERE parent_allocation_id=?",
        [allocationId],
      ),
    ).toEqual({ n: 1n });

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
    ).toEqual({ n: 2n });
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
      expect(await sdk.admin.releaseHyperVUbuntu(allocationId)).toMatchObject({
        phase: "draining",
        rootClaim: request.capacity,
      });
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
    ).toEqual({ n: 2n });
    expect(native.actions).toEqual(["create", "stop", "destroy"]);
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
    await app?.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
