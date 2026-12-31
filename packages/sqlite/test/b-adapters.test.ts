import { SQLiteOperationStore } from "../src/execution/operation-store.js";
import { checkoutVolumeCreateEffectKey } from "@hitchlet/contracts/internal";
import type { ResourceJournalEntry } from "@hitchlet/execution-contract";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openStorage, StorageError, type Storage } from "@hitchlet/sqlite";
import type { SqlValue } from "../src/protocol.js";
import type { RecoveryState } from "@hitchlet/maintenance";
import { SQLiteManagementStore } from "../src/administration/management-store.js";
import { SQLiteProfileRevocationStore } from "../src/administration/profile-revocation-store.js";
import { SQLiteProfileStore } from "../src/administration/profile-store.js";
import { initializeSimulatorLedger } from "../src/administration/initialize-ledger.js";
import { SQLiteAdminCommandStore } from "../src/audit/admin-command-store.js";
import { SQLiteLeaseMemory } from "../src/execution/lease-memory.js";
import { SQLiteLeaseAccessReadStore } from "../src/lease-access-read-store.js";
import { SQLiteLeaseMonitoring } from "../src/lease-monitoring.js";
import { SQLiteLeaseRemoteStore } from "../src/lease-remote-store.js";
import { SQLiteRecoveryStore } from "../src/maintenance/recovery-store.js";
import { SQLiteSystemProfiles } from "../src/system-profiles.js";
import { SQLiteTicketTerminationStore } from "../src/tickets/termination-store.js";
import { SQLiteCheckoutStorage } from "../src/checkout-storage.js";

type Query = (sql: string, params: readonly SqlValue[]) => unknown;
type Mutation = (
  sql: string,
  params: readonly SqlValue[],
) => { changes: bigint; lastInsertRowid: bigint };
interface FakeHandlers {
  readonly get?: Query;
  readonly all?: Query;
  readonly run?: Mutation;
}

/** Provides the query surface used by adapter mapping tests. */
function fakeStorage(handlers: FakeHandlers): Storage {
  const get = handlers.get ?? (() => undefined);
  const all = handlers.all ?? (() => []);
  const run = handlers.run ?? (() => ({ changes: 1n, lastInsertRowid: 0n }));
  return {
    async run(sql: string, params: readonly SqlValue[] = []) {
      return run(sql, params);
    },
    async get<T = Record<string, SqlValue>>(
      sql: string,
      params: readonly SqlValue[] = [],
    ) {
      return get(sql, params) as T | undefined;
    },
    async all<T = Record<string, SqlValue>>(
      sql: string,
      params: readonly SqlValue[] = [],
    ) {
      return all(sql, params) as T[];
    },
    async batchTransaction() {
      return [];
    },
    async commitFoundationTicket() {
      throw new Error("Foundation is unused in this adapter test");
    },
    async backup() {},
    async check() {},
    async close() {},
  };
}

const liveProfile = {
  accessHost: "192.0.2.1",
  networkCidrBase: "172.25.0.0/16",
  userlandProxy: false,
  managementDenyRevisionId: randomUUID(),
  managementDenyRules: [],
  runtimeAgent: {
    id: randomUUID(),
    baseUrl: "https://agent.test",
    tokenSecretRef: `secret:${"a".repeat(32)}`,
    caSecretRef: `secret:${"b".repeat(32)}`,
    clientCertSecretRef: `secret:${"c".repeat(32)}`,
    clientKeySecretRef: `secret:${"d".repeat(32)}`,
  },
};

const identity = {
  installationId: "installation",
  runtimeIdentityId: "runtime",
  connectionRevisionId: "revision",
  allocationId: "allocation",
  generation: 1,
  operationId: "provision",
  controlVersion: 1,
  purpose: "tenant" as const,
};

const cleanup: { dir: string; storage?: Storage }[] = [];

afterEach(async () => {
  for (const item of cleanup.splice(0)) {
    await item.storage?.close().catch(() => undefined);
    await rm(item.dir, { recursive: true, force: true });
  }
});

async function seeded(): Promise<{
  storage: Storage;
  receipt: Awaited<ReturnType<typeof initializeSimulatorLedger>>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-b-adapter-"));
  const entry: { dir: string; storage?: Storage } = { dir };
  cleanup.push(entry);
  const storage = await openStorage(dir);
  entry.storage = storage;
  const receipt = await initializeSimulatorLedger(storage);
  return { storage, receipt };
}

async function seedLease(
  storage: Storage,
  receipt: Awaited<ReturnType<typeof initializeSimulatorLedger>>,
  ids: {
    machineId: string;
    nodeId: string;
    runtimeId: string;
    artifactId: string;
    networkRevisionId: string;
  },
): Promise<{ ticketId: string; allocationId: string; leaseId: string }> {
  const now = Date.now();
  const ticketId = randomUUID();
  const allocationId = randomUUID();
  const leaseId = randomUUID();
  const requestHash = "a".repeat(64);
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,phase,cleanup_status,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,version,created_at_ms,updated_at_ms,queue_deadline_ms,ready_at_ms) VALUES(?,?,?,?,'ready','not_needed','{}',?,'{}',500,512,0,1,?,?,?,?)",
      params: [
        ticketId,
        receipt.consumerId,
        receipt.imageVersionId,
        ids.networkRevisionId,
        requestHash,
        now,
        now,
        now + 60_000,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO allocations(id,purpose,ticket_id,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,control_version,desired_state,observed_state,cleanup_status,resource_contract_json,ownership_json,version,created_at_ms,updated_at_ms) VALUES(?,'tenant',?,?,?,?,?,1,1,'present','running','pending','{}','{}',1,?,?)",
      params: [
        allocationId,
        ticketId,
        ids.machineId,
        ids.nodeId,
        ids.runtimeId,
        ids.artifactId,
        now,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO leases(id,ticket_id,allocation_id,generation,state,version,created_at_ms,updated_at_ms,claim_by_ms,claimed_at_ms,expires_at_ms,renew_until_ms) VALUES(?,?,?,1,'active',1,?,?,?,?,?,?)",
      params: [
        leaseId,
        ticketId,
        allocationId,
        now,
        now,
        now - 1_000,
        now,
        now + 600_000,
        now + 600_000,
      ],
    },
  ]);
  return { ticketId, allocationId, leaseId };
}

describe("Stage-1 SQLite B adapter ports", () => {
  it("implements profile ports and business management initialization counts", async () => {
    const { storage, receipt } = await seeded();
    const now = Date.now();
    const profiles = new SQLiteProfileStore(storage, () => now);
    const listed = await profiles.listProfiles("network");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      kind: "network",
      version: 1,
      revision: 1,
      protocol: null,
      secretVersionRef: null,
      config: {
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      },
    });
    expect(typeof listed[0]!.config).toBe("object");
    const created = await profiles.createProfile("network", {
      name: "second network",
      config: {
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      },
      authorizedConsumerIds: [receipt.consumerId],
    });
    expect(created).toMatchObject({ revision: 1, version: 1 });
    expect(
      await new SQLiteProfileRevocationStore(storage, () => now).revisions(
        "network",
        created.id,
      ),
    ).toEqual([
      {
        id: created.revisionId,
        profileId: created.id,
        revision: 1,
        isCurrent: true,
        revokedAt: null,
      },
    ]);
    const management = new SQLiteManagementStore(storage, () => now);
    const initialization = await management.initialization();
    expect(initialization).toEqual({
      connections: 1,
      machines: 1,
      nodes: 1,
      publishedVersions: 1,
    });
    expect(
      Object.values(initialization).every((value) => typeof value === "number"),
    ).toBe(true);
  });

  it("limits the consumer catalog to tenant artifacts without deleting platform images", async () => {
    const { storage, receipt } = await seeded();
    const management = new SQLiteManagementStore(storage, Date.now);
    const guest = randomUUID();
    const platform = randomUUID();
    for (const [id, mechanism] of [
      [guest, "hyperv-guest-bootstrap-v1"],
      [platform, "hyperv-platform-ubuntu-v1"],
    ] as const) {
      await storage.run(
        `INSERT INTO image_artifacts(id,image_version_id,backend_kind,environment_kind,architecture,guest_os,variant,artifact_ref,content_digest,
            minimum_cpu_millis,minimum_memory_mib,minimum_scratch_mib,requirements_json,access_recipe_json,created_at_ms)
          VALUES(?,?,'hyperv','vm','amd64','linux',?,?,?,1000,512,0,?,'{}',?)`,
        [
          id,
          receipt.imageVersionId,
          mechanism,
          id,
          "sha256:" + "a".repeat(64),
          JSON.stringify({ bootstrap: { mechanism } }),
          Date.now(),
        ],
      );
    }
    const versions = await management.versions();
    expect(versions).toHaveLength(2);
    expect(versions.map((entry) => entry.platform.artifactId)).toContain(guest);
    expect(versions.some((entry) => entry.platform.kind === "container")).toBe(
      true,
    );
    expect(await management.artifactImageId(platform)).toBe(receipt.imageId);
    expect(await management.nodes()).toMatchObject([
      { provider: "docker", architecture: "amd64" },
    ]);
  });

  it("maps lease monitoring profiles to business booleans without raw columns", async () => {
    let dueSql = "";
    const storage = fakeStorage({
      get: (sql: string) => {
        if (sql.includes("SELECT a.id AS allocationId")) {
          return {
            allocationId: "allocation",
            generation: 3n,
            runtimeIdentityId: "runtime",
            nodeId: "node",
            leaseId: "lease",
            containerId: "a".repeat(64),
            connectionRevisionId: "revision",
          };
        }
        return undefined;
      },
      all: (sql: string) => {
        dueSql = sql;
        return [
          {
            leaseId: "lease",
            ticketId: "ticket",
            allocationId: "allocation",
            generation: 2n,
            containerId: "b".repeat(64),
            connectionRevisionId: "revision",
            runtimeIdentityId: "runtime",
            nodeId: "node",
            sessionId: "session",
            openedAtMs: 10n,
            enabled: 1n,
            intervalSeconds: 5n,
            retentionDays: 7n,
            state: "running",
            cursorStream: "stream",
            cursorSequence: 2n,
            cursorClockOffset: null,
            restartPending: 0n,
            lastSampleAtMs: 20n,
            eventsReadThroughMs: null,
            live: 0n,
            stopAtMs: 30n,
          },
        ];
      },
    });
    const monitoring = new SQLiteLeaseMonitoring(storage);
    expect(await monitoring.profileTarget("ticket", "owner")).toEqual({
      allocationId: "allocation",
      generation: 3,
      containerId: "a".repeat(64),
      connectionRevisionId: "revision",
      runtimeIdentityId: "runtime",
      nodeId: "node",
      leaseId: "lease",
    });
    expect(await monitoring.dueProfiles("lease")).toEqual([
      {
        leaseId: "lease",
        ticketId: "ticket",
        allocationId: "allocation",
        generation: 2,
        containerId: "b".repeat(64),
        connectionRevisionId: "revision",
        runtimeIdentityId: "runtime",
        nodeId: "node",
        sessionId: "session",
        openedAtMs: 10,
        enabled: true,
        intervalSeconds: 5,
        retentionDays: 7,
        state: "running",
        cursorStream: "stream",
        cursorSequence: 2,
        cursorClockOffset: null,
        restartPending: false,
        lastSampleAtMs: 20,
        eventsReadThroughMs: null,
        live: false,
        stopAtMs: 30,
      },
    ]);
    expect(dueSql).toContain("ORDER BY p.lease_id");
  });

  it("maps system profile targets to parsed Runtime profiles", async () => {
    let targetSql = "";
    const storage = fakeStorage({
      get: (sql: string) => {
        targetSql = sql;
        return {
          runtimeIdentityId: "runtime",
          nativeEngineId: "engine",
          installationId: "installation",
          config: JSON.stringify({ runtimeProfile: liveProfile }),
        };
      },
    });
    const profiles = new SQLiteSystemProfiles(storage);
    const target = await profiles.target("engine", "node");
    expect(target).toEqual({
      runtimeIdentityId: "runtime",
      nativeEngineId: "engine",
      installationId: "installation",
      runtimeProfile: liveProfile,
    });
    expect(target && Object.keys(target).sort()).toEqual([
      "installationId",
      "nativeEngineId",
      "runtimeIdentityId",
      "runtimeProfile",
    ]);
    expect(targetSql).toContain(
      "json_type(n.config_json,'$.runtimeProfile.runtimeAgent')='object'",
    );
  });

  it("decodes the full Hyper-V console node configuration", async () => {
    const storage = fakeStorage({
      get: () => ({
        config_json: JSON.stringify({
          executionMode: "docker",
          runtimeProfile: liveProfile,
        }),
        connection_revision_id: "revision",
        controller_epoch: 4n,
        authorized_until_ms: 5_000n,
      }),
    });
    const target = await new SQLiteLeaseAccessReadStore(
      storage,
    ).readHyperVConsoleTarget(identity);
    expect(target).toEqual({
      nodeConfig: { executionMode: "docker", runtimeProfile: liveProfile },
      connectionRevisionId: "revision",
      controllerEpoch: 4,
      authorizedUntilMs: 5_000,
    });
    expect(target && "configJson" in target).toBe(false);
  });

  it("maps lease memory state and target to business values", async () => {
    const queries: string[] = [];
    const storage = fakeStorage({
      get: (sql: string) => {
        queries.push(sql);
        if (sql.includes("AS requirements")) {
          return {
            allocation: "allocation",
            machine: "machine",
            node: "node",
            claim: "claim",
            claimVersion: 2n,
            charged: 512n,
            controlVersion: 1n,
            initial: 512n,
            ceiling: 1_024n,
            evidence: null,
            requirements: "{}",
          };
        }
        return {
          identity: JSON.stringify({
            installationId: "installation",
            allocationId: "allocation",
            generation: 1,
            controlVersion: 1,
            operationId: "provision",
            purpose: "tenant",
            runtimeIdentityId: "runtime",
            connectionRevisionId: "revision",
          }),
          contractHash: "sha256:contract",
          nativeIds: JSON.stringify(["a".repeat(64)]),
        };
      },
    });
    const memory = new SQLiteLeaseMemory(storage);
    const command = {
      consumerId: "consumer",
      ticketId: "ticket",
      leaseId: "lease",
      generation: 1,
      memoryMiB: 768,
    };
    const state = await memory.read(command);
    expect(state).toEqual({
      allocation: "allocation",
      controlVersion: 1,
      confirmedMiB: 512,
      pendingMiB: null,
      ceiling: 1_024,
      gatewayMemoryMiB: 0,
    });
    expect(Object.keys(state).sort()).toEqual([
      "allocation",
      "ceiling",
      "confirmedMiB",
      "controlVersion",
      "gatewayMemoryMiB",
      "pendingMiB",
    ]);
    expect(await memory.target("allocation", 1)).toEqual({
      identity: {
        installationId: "installation",
        runtimeIdentityId: "runtime",
        connectionRevisionId: "revision",
        allocationId: "allocation",
        generation: 1,
        operationId: "provision",
        controlVersion: 1,
        purpose: "tenant",
      },
      contractHash: "sha256:contract",
      nativeIds: ["a".repeat(64)],
    });
    expect(queries.at(-1)).toContain("a.control_version=?");
  });

  it("maps recovery context and active allocations to business facts", async () => {
    const recoveryId = randomUUID();
    const storage = fakeStorage({
      get: (sql: string) => {
        if (sql.includes("SELECT recovery_json,version")) {
          return {
            recovery_json: JSON.stringify({
              id: recoveryId,
              restoredAtMs: 123,
              stage: "controls_required",
              oldConnectionRevisions: [],
              oldRuntimeProfiles: [],
              restoredAllocationIds: [],
            }),
            version: 7n,
          };
        }
        if (sql.includes("FROM provider_connection_revisions")) {
          return {
            runtime_identity_id: "runtime",
            secret_version_ref: "secret:ref",
          };
        }
        if (sql.includes("FROM installations")) {
          return { controller_epoch: 9n };
        }
        return undefined;
      },
      all: () => [
        {
          id: "allocation",
          purpose: "tenant",
          node_id: "node",
          version: 1n,
          node_version: 2n,
          ticket_version: 3n,
          operation_version: 4n,
          lease_version: 5n,
          observed_state: "running",
          phase: "ready",
          lease_state: "active",
          expires_at_ms: 6_000n,
          integrity: JSON.stringify({ observedAtMs: 55, state: "healthy" }),
          controller_epoch: 8n,
          admission: "disabled",
          control_version: 9n,
          operation_control: 9n,
        },
      ],
    });
    const store = new SQLiteRecoveryStore(storage);
    expect(await store.context()).toEqual({
      version: 7,
      recovery: {
        id: recoveryId,
        restoredAtMs: 123,
        stage: "controls_required",
        oldConnectionRevisions: [],
        oldRuntimeProfiles: [],
        restoredAllocationIds: [],
        quarantinedNodes: [],
      },
    });
    expect(await store.activatedRevision("rev", "conn")).toEqual({
      runtimeIdentityId: "runtime",
      secretVersionRef: "secret:ref",
    });
    expect(await store.epoch()).toBe(9);
    expect(await store.activeAllocations()).toEqual([
      {
        id: "allocation",
        purpose: "tenant",
        nodeId: "node",
        version: 1,
        nodeVersion: 2,
        ticketVersion: 3,
        operationVersion: 4,
        leaseVersion: 5,
        observedState: "running",
        phase: "ready",
        leaseState: "active",
        expiresAtMs: 6_000,
        integrity: { observedAtMs: 55, state: "healthy" },
        controllerEpoch: 8,
        admission: "disabled",
        controlVersion: 9,
        operationControlVersion: 9,
      },
    ]);
  });

  it("accepts controls and fences recovery approval in SQLite", async () => {
    const { storage, receipt } = await seeded();
    const node = (await storage.get<{
      id: string;
      runtime_identity_id: string;
      version: bigint;
    }>("SELECT id,runtime_identity_id,version FROM nodes LIMIT 1"))!;
    await storage.run(
      "UPDATE installations SET controller_epoch=3 WHERE singleton=1",
    );
    const now = Date.now();
    const recoveryId = randomUUID();
    const recovery = {
      id: recoveryId,
      restoredAtMs: now - 1_000,
      stage: "controls_required" as const,
      oldConnectionRevisions: [],
      oldRuntimeProfiles: [
        {
          nodeId: node.id,
          runtimeIdentityId: node.runtime_identity_id,
          runtimeProfile: liveProfile,
        },
      ],
      restoredAllocationIds: [],
    };
    await storage.run(
      "UPDATE system_maintenance SET paused=1,recovery_json=?,version=version+1,updated_at_ms=? WHERE singleton=1",
      [JSON.stringify(recovery), now],
    );
    const store = new SQLiteRecoveryStore(storage);
    const context = await store.context();
    expect(context).toBeDefined();
    expect(context!.recovery?.quarantinedNodes).toEqual([]);
    const nextProfile = {
      ...liveProfile,
      runtimeAgent: {
        ...liveProfile.runtimeAgent,
        tokenSecretRef: `secret:${"e".repeat(32)}`,
      },
    };
    const nextState: RecoveryState = {
      ...context!.recovery!,
      stage: "reconciling",
      quarantinedNodes: [],
    };
    await store.acceptControls({
      expectedVersion: context!.version,
      expectedState: context!.recovery!,
      nextState,
      transports: {
        [node.runtime_identity_id]: {
          connectionRevisionId: "revision",
          runtimeProfile: nextProfile,
        },
      },
      epochFloor: 57,
      acceptedAtMs: now + 10,
    });
    const maintenance = (await storage.get<{
      recovery_json: string;
      transports_json: string;
      version: bigint;
    }>(
      "SELECT recovery_json,transports_json,version FROM system_maintenance WHERE singleton=1",
    ))!;
    expect(JSON.parse(maintenance.recovery_json)).toEqual(nextState);
    expect(JSON.parse(maintenance.transports_json)).toEqual({
      [node.runtime_identity_id]: {
        connectionRevisionId: "revision",
        runtimeProfile: nextProfile,
      },
    });
    expect(maintenance.version).toBe(3n);
    expect(
      await storage.get("SELECT controller_epoch FROM installations"),
    ).toEqual({ controller_epoch: 58n });
    const updatedNode = (await storage.get<{
      config_json: string;
      version: bigint;
    }>("SELECT config_json,version FROM nodes WHERE id=?", [node.id]))!;
    expect(JSON.parse(updatedNode.config_json).runtimeProfile).toEqual(
      nextProfile,
    );
    expect(updatedNode.version).toBe(node.version + 1n);
    expect(
      await storage.get(
        "SELECT action FROM audit_entries WHERE target_id=? ORDER BY id DESC LIMIT 1",
        [recoveryId],
      ),
    ).toEqual({ action: "system.control_reacquired" });

    await expect(
      store.acceptControls({
        expectedVersion: context!.version,
        expectedState: context!.recovery!,
        nextState,
        transports: {
          [node.runtime_identity_id]: {
            connectionRevisionId: "revision",
            runtimeProfile: nextProfile,
          },
        },
        epochFloor: 57,
        acceptedAtMs: now + 11,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });

    const current = await store.context();
    const approvalRequest = randomUUID();
    await store.approve({
      expectedVersion: current!.version,
      state: current!.recovery!,
      allocations: [],
      actor: receipt.adminId,
      requestId: approvalRequest,
      reason: "reviewed",
      approvedAtMs: now + 20,
      controllerEpoch: 58,
      validBeforeMs: now + 60_000,
    });
    expect(await store.context()).toEqual({
      version: 4,
      recovery: null,
    });
    expect(
      await storage.get(
        "SELECT reason FROM system_maintenance WHERE singleton=1",
      ),
    ).toEqual({ reason: "reviewed" });
    expect(
      await storage.get("SELECT action FROM audit_entries WHERE request_id=?", [
        approvalRequest,
      ]),
    ).toEqual({ action: "system.recovery_approved" });

    await storage.run(
      "UPDATE system_maintenance SET recovery_json=?,version=version+1 WHERE singleton=1",
      [JSON.stringify(nextState)],
    );
    const fenced = await store.context();
    const rejectedRequest = randomUUID();
    await expect(
      store.approve({
        expectedVersion: fenced!.version,
        state: fenced!.recovery!,
        allocations: [],
        actor: receipt.adminId,
        requestId: rejectedRequest,
        reason: "reviewed",
        approvedAtMs: now,
        controllerEpoch: 58,
        validBeforeMs: now,
      }),
    ).rejects.toBeInstanceOf(StorageError);
    expect(
      await storage.get(
        "SELECT recovery_json FROM system_maintenance WHERE singleton=1",
      ),
    ).toEqual({ recovery_json: JSON.stringify(nextState) });
    expect(
      await storage.get("SELECT id FROM audit_entries WHERE request_id=?", [
        rejectedRequest,
      ]),
    ).toBeUndefined();
  });

  it("fences restored allocations and quarantines unknown claims on approval", async () => {
    const { storage, receipt } = await seeded();
    const node = (await storage.get<{
      id: string;
      machine_id: string;
      runtime_identity_id: string;
      pool_id: string;
    }>("SELECT id,machine_id,runtime_identity_id,pool_id FROM nodes LIMIT 1"))!;
    const artifact = (await storage.get<{ id: string }>(
      "SELECT id FROM image_artifacts WHERE image_version_id=? LIMIT 1",
      [receipt.imageVersionId],
    ))!;
    const networkRevision = (await storage.get<{ id: string }>(
      "SELECT id FROM network_profile_revisions WHERE profile_id=? LIMIT 1",
      [receipt.networkProfileId],
    ))!;
    const lease = await seedLease(storage, receipt, {
      machineId: node.machine_id,
      nodeId: node.id,
      runtimeId: node.runtime_identity_id,
      artifactId: artifact.id,
      networkRevisionId: networkRevision.id,
    });
    const claimId = randomUUID();
    const now = Date.now();
    await storage.batchTransaction([
      {
        kind: "run",
        sql: "UPDATE allocations SET observed_state='unknown' WHERE id=?",
        params: [lease.allocationId],
      },
      {
        kind: "run",
        sql: "UPDATE nodes SET admission='disabled' WHERE id=?",
        params: [node.id],
      },
      {
        kind: "run",
        sql: "INSERT INTO capacity_claims(id,allocation_id,pool_id,component,state,cpu_millis,memory_mib,scratch_mib,version,created_at_ms,updated_at_ms) VALUES(?,?,?,'combined','committed',1,1,0,1,?,?)",
        params: [claimId, lease.allocationId, node.pool_id, now, now],
      },
    ]);
    const recoveryState = {
      id: randomUUID(),
      restoredAtMs: now - 1_000,
      stage: "reconciling" as const,
      oldConnectionRevisions: [],
      oldRuntimeProfiles: [],
      restoredAllocationIds: [lease.allocationId],
      quarantinedNodes: [node.id],
    };
    await storage.run(
      "UPDATE system_maintenance SET paused=1,recovery_json=?,version=version+1 WHERE singleton=1",
      [JSON.stringify(recoveryState)],
    );
    const store = new SQLiteRecoveryStore(storage);
    const context = await store.context();
    const active = await store.activeAllocations();
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      id: lease.allocationId,
      observedState: "unknown",
      controlVersion: 1,
      nodeVersion: 1,
      ticketVersion: 1,
      leaseVersion: 1,
      operationVersion: null,
      admission: "disabled",
    });
    const installation = (await storage.get<{ controller_epoch: bigint }>(
      "SELECT controller_epoch FROM installations WHERE singleton=1",
    ))!;
    const allocationBefore = await storage.get(
      "SELECT version FROM allocations WHERE id=?",
      [lease.allocationId],
    );
    const requestId = randomUUID();
    await store.approve({
      expectedVersion: context!.version,
      state: context!.recovery!,
      allocations: active,
      actor: receipt.adminId,
      requestId,
      reason: "fresh evidence",
      approvedAtMs: now + 10,
      controllerEpoch: Number(installation.controller_epoch),
      validBeforeMs: null,
    });
    expect(
      await storage.get("SELECT state FROM capacity_claims WHERE id=?", [
        claimId,
      ]),
    ).toEqual({ state: "quarantined" });
    expect(
      await storage.get("SELECT version FROM allocations WHERE id=?", [
        lease.allocationId,
      ]),
    ).toEqual(allocationBefore);
    expect(await store.context()).toEqual({
      version: context!.version + 1,
      recovery: null,
    });

    await storage.run(
      "UPDATE system_maintenance SET recovery_json=?,version=version+1 WHERE singleton=1",
      [JSON.stringify(recoveryState)],
    );
    const rejectedRequest = randomUUID();
    const staleContext = await store.context();
    const staleAllocations = await store.activeAllocations();
    await storage.run("UPDATE allocations SET version=version+1 WHERE id=?", [
      lease.allocationId,
    ]);
    await storage.run(
      "UPDATE capacity_claims SET state='committed' WHERE id=?",
      [claimId],
    );
    await expect(
      store.approve({
        expectedVersion: staleContext!.version,
        state: staleContext!.recovery!,
        allocations: staleAllocations,
        actor: receipt.adminId,
        requestId: rejectedRequest,
        reason: "stale evidence",
        approvedAtMs: now + 20,
        controllerEpoch: Number(installation.controller_epoch),
        validBeforeMs: null,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    expect(await store.context()).toMatchObject({
      version: staleContext!.version,
      recovery: recoveryState,
    });
    expect(
      await storage.get("SELECT state FROM capacity_claims WHERE id=?", [
        claimId,
      ]),
    ).toEqual({ state: "committed" });
    expect(
      await storage.get("SELECT id FROM audit_entries WHERE request_id=?", [
        rejectedRequest,
      ]),
    ).toBeUndefined();
  });

  it("implements the admin command store port with business receipts", async () => {
    const { storage, receipt } = await seeded();
    const now = 1_700_000_000_000;
    const store = new SQLiteAdminCommandStore(storage, () => now);
    const path = "POST /v1/test";
    const body = { value: 1 };
    expect(
      await store.prepare(receipt.adminId, "failed-key", path, body),
    ).toEqual({
      fresh: true,
    });
    await store.complete(receipt.adminId, "failed-key", path, 500, {});
    await expect(
      store.prepare(receipt.adminId, "failed-key", path, body),
    ).rejects.toMatchObject({ code: "management_result_unknown" });
    expect(await store.prepare(receipt.adminId, "ok-key", path, body)).toEqual({
      fresh: true,
    });
    await store.complete(receipt.adminId, "ok-key", path, 200, { ok: true });
    expect(await store.prepare(receipt.adminId, "ok-key", path, body)).toEqual({
      fresh: false,
      status: 200,
      body: { ok: true },
    });
    await expect(
      store.prepare(receipt.adminId, "ok-key", path, { value: 2 }),
    ).rejects.toMatchObject({ code: "conflict" });
    const receipts = await store.receipts(receipt.adminId);
    expect(receipts).toHaveLength(2);
    expect(receipts.find((item) => item.key === "ok-key")).toMatchObject({
      key: "ok-key",
      path,
      state: "completed",
      status: 200,
      createdAtMs: now,
      reviewedAtMs: null,
    });
    expect(receipts.find((item) => item.key === "failed-key")).toMatchObject({
      key: "failed-key",
      state: "unknown",
      status: null,
    });
    const reviewed = await store.review(
      receipt.adminId,
      {
        key: "failed-key",
        path,
        evidenceTargetId: receipt.adminId,
        reason: "operator investigation",
      },
      randomUUID(),
    );
    expect(reviewed).toMatchObject({
      key: "failed-key",
      path,
      state: "unknown",
      reviewedAtMs: now,
    });
  });

  it("implements lease remote bindings, fences, and bounded cleanup pages", async () => {
    const { storage, receipt } = await seeded();
    const node = (await storage.get<{
      id: string;
      machine_id: string;
      runtime_identity_id: string;
    }>("SELECT id,machine_id,runtime_identity_id FROM nodes LIMIT 1"))!;
    const artifact = (await storage.get<{ id: string }>(
      "SELECT id FROM image_artifacts WHERE image_version_id=? LIMIT 1",
      [receipt.imageVersionId],
    ))!;
    const networkRevision = (await storage.get<{ id: string }>(
      "SELECT id FROM network_profile_revisions WHERE profile_id=? LIMIT 1",
      [receipt.networkProfileId],
    ))!;
    const ids = {
      machineId: node.machine_id,
      nodeId: node.id,
      runtimeId: node.runtime_identity_id,
      artifactId: artifact.id,
      networkRevisionId: networkRevision.id,
    };
    const main = await seedLease(storage, receipt, ids);
    const store = new SQLiteLeaseRemoteStore(storage);
    expect(await store.allocation(main.leaseId, 1)).toBe(main.allocationId);
    expect(await store.allocation(main.leaseId, 2)).toBeUndefined();
    expect(
      await store.add(
        main.leaseId,
        1,
        "ssh",
        main.allocationId,
        "secret-1",
        null,
      ),
    ).toBe(true);
    expect(
      await store.add(
        main.leaseId,
        1,
        "ssh",
        main.allocationId,
        "secret-1",
        null,
      ),
    ).toBe(false);
    expect(await store.list(main.leaseId, 1)).toEqual([
      {
        leaseId: main.leaseId,
        generation: 1,
        protocol: "ssh",
        allocationId: main.allocationId,
        state: "opening",
        secretRef: "secret-1",
        username: null,
        fingerprint: null,
        issue: null,
        desktop: null,
      },
    ]);
    const binding = (await store.list(main.leaseId, 1))[0]!;
    await store.update(
      { ...binding, secretRef: "different-secret" },
      "closing",
      "wrong",
    );
    expect((await store.list(main.leaseId, 1))[0]!.state).toBe("opening");
    await store.update(binding, "ready", null, "ubuntu", "SHA256:host");
    const readyBinding = (await store.list(main.leaseId, 1))[0]!;
    await store.update(readyBinding, "closing", null);
    expect((await store.list(main.leaseId, 1))[0]).toMatchObject({
      state: "closing",
      username: "ubuntu",
      fingerprint: "SHA256:host",
    });
    await store.remove({ ...binding, secretRef: "different-secret" });
    expect(await store.list(main.leaseId, 1)).toHaveLength(1);
    await store.remove(binding);
    expect(await store.list(main.leaseId, 1)).toEqual([]);

    const cleanupLeases: {
      allocationId: string;
      leaseId: string;
    }[] = [];
    for (let index = 0; index < 25; index++) {
      const lease = await seedLease(storage, receipt, ids);
      await store.add(
        lease.leaseId,
        1,
        "ssh",
        lease.allocationId,
        `cleanup-${index}`,
        null,
      );
      cleanupLeases.push(lease);
    }
    const firstCleaned = cleanupLeases[0]!;
    await storage.run(
      "UPDATE allocations SET desired_state='absent',observed_state='absent',cleanup_status='complete' WHERE id=?",
      [firstCleaned.allocationId],
    );
    const firstPage = await store.released();
    expect(firstPage.items).toHaveLength(24);
    expect(typeof firstPage.next).toBe("string");
    expect(firstPage.items[0]).toMatchObject({
      leaseId: firstCleaned.leaseId,
      allocationCleaned: true,
    });
    for (const item of firstPage.items) {
      expect(typeof item.allocationCleaned).toBe("boolean");
      expect("cleanup_cursor" in item).toBe(false);
      expect("cleanup_end" in item).toBe(false);
    }
    const secondPage = await store.released(firstPage.next);
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.next).toBeUndefined();
    expect(secondPage.items[0]!.allocationCleaned).toBe(false);
    expect(
      await store.add(
        cleanupLeases[1]!.leaseId,
        1,
        "vnc",
        cleanupLeases[1]!.allocationId,
        "desktop",
        "xfce",
      ),
    ).toBe(true);
    expect(
      (await store.list(cleanupLeases[1]!.leaseId, 1)).find(
        (item) => item.protocol === "vnc",
      ),
    ).toMatchObject({ protocol: "vnc", desktop: "xfce" });
  });
});
it("fences wire creation and recovers its exact receipt on the original workload", async () => {
  const { storage, receipt } = await seeded();
  const ids = await storage.get<{
    machineId: string;
    nodeId: string;
    runtimeId: string;
    revision: string;
    artifactId: string;
    networkRevisionId: string;
  }>(
    "SELECT n.machine_id machineId,n.id nodeId,n.runtime_identity_id runtimeId,r.id revision,a.id artifactId,p.id networkRevisionId FROM nodes n JOIN provider_connection_revisions r ON r.verified_runtime_identity_id=n.runtime_identity_id JOIN image_artifacts a ON a.image_version_id=? JOIN network_profile_revisions p ON p.profile_id=? LIMIT 1",
    [receipt.imageVersionId, receipt.networkProfileId],
  );
  if (!ids) throw Error("missing test node");
  const { allocationId } = await seedLease(storage, receipt, ids);
  const operationId = randomUUID(),
    now = Date.now(),
    cid = "a".repeat(64),
    peer = "b".repeat(64),
    wire = "c".repeat(64);
  await storage.run(
    "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,owner_token,locked_until_ms,next_check_at_ms,created_at_ms,updated_at_ms) SELECT ?,?,?,?,1,1,controller_epoch,'allocation.provision','test',?,'running',?,'{}',?,'owner',?,?,?,? FROM installations WHERE singleton=1",
    [
      operationId,
      allocationId,
      ids.runtimeId,
      ids.revision,
      randomUUID(),
      "a".repeat(64),
      JSON.stringify({
        createJournalVersion: 1,
        createEffects: {
          container: {
            state: "observed",
            resourceId: cid,
            peer: { name: "hitchlet-peer-" + cid, state: "unknown" },
          },
        },
      }),
      now + 60000,
      now,
      now,
      now,
    ],
  );
  const store = new SQLiteOperationStore(storage, { docker: true });
  const create = (name = "hitchlet-wire-" + cid) =>
    store.beforeCreate({
      operationId,
      token: "owner",
      operationVersion: 1,
      now,
      effect: {
        kind: "container",
        key: "container_wire",
        name,
        requestHash: "b".repeat(64),
      },
    });
  const observe = (
    projectWireId?: string,
    projectPeerId: string | null = peer,
  ) =>
    store.recordResource({
      id: cid,
      nodeId: ids.nodeId,
      allocationId,
      generation: 1,
      kind: "container",
      ownership: "owned",
      identity: {
        ...identity,
        operationId,
        allocationId,
        runtimeIdentityId: ids.runtimeId,
        connectionRevisionId: ids.revision,
      },
      observedAtMs: now,
      details: { ...(projectPeerId && { projectPeerId }), projectWireId },
    });
  const blocked = { code: "STORAGE_CAS_FAILED" };
  await expect(create()).rejects.toMatchObject(blocked);
  await observe();
  expect(await store.unknownCreateEffects(allocationId)).toBe(false);
  await expect(create("hitchlet-wire-foreign")).rejects.toMatchObject(blocked);
  const attempts = await Promise.allSettled([create(), create()]);
  expect(attempts.map((x) => x.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect(await store.unknownCreateEffects(allocationId)).toBe(true);
  await expect(observe(wire, "e".repeat(64))).rejects.toMatchObject(blocked);
  expect(await store.unknownCreateEffects(allocationId)).toBe(true);
  await storage.run(
    "UPDATE operations SET state='unknown', owner_token=NULL,locked_until_ms=NULL WHERE id=?",
    [operationId],
  );
  // The peer may already have been removed before a late helper is seen.
  await observe(wire, null);
  await observe(wire);
  expect(await store.unknownCreateEffects(allocationId)).toBe(false);
  await expect(observe("d".repeat(64))).rejects.toMatchObject(blocked);
  const row = await storage.get<{ id: string }>(
    "SELECT json_extract(details_json,'$.projectWireId') id FROM managed_resources WHERE allocation_id=?",
    [allocationId],
  );
  expect(row?.id).toBe(wire);
});

it("reconciles Workspace effects only under the original create or its current return claim", async () => {
  const { storage, receipt } = await seeded();
  const ids = await storage.get<{
    machineId: string;
    nodeId: string;
    runtimeId: string;
    revision: string;
    artifactId: string;
    networkRevisionId: string;
    installationId: string;
    epoch: bigint;
  }>(
    `SELECT n.machine_id machineId,n.id nodeId,n.runtime_identity_id runtimeId,
       r.id revision,a.id artifactId,p.id networkRevisionId,i.installation_id installationId,i.controller_epoch epoch
     FROM nodes n JOIN provider_connection_revisions r ON r.verified_runtime_identity_id=n.runtime_identity_id
     JOIN image_artifacts a ON a.image_version_id=? JOIN network_profile_revisions p ON p.profile_id=?
     CROSS JOIN installations i LIMIT 1`,
    [receipt.imageVersionId, receipt.networkProfileId],
  );
  if (!ids) throw Error("missing test node");
  const { allocationId, ticketId, leaseId } = await seedLease(
    storage,
    receipt,
    ids,
  );
  const operationId = randomUUID();
  const contractId = randomUUID();
  const contractHash = "b".repeat(64);
  const now = Date.now();
  await storage.batchTransaction([
    {
      kind: "run",
      sql: `INSERT INTO resolved_provision_contracts
       SELECT ?,?,?,?, ?,id,?,'[]','{}' FROM platform_network_deny_revisions ORDER BY revision DESC LIMIT 1`,
      params: [
        contractId,
        ids.nodeId,
        contractHash,
        now,
        ids.networkRevisionId,
        contractHash,
      ],
      expectChanges: 1,
    },
    {
      kind: "run",
      sql: "UPDATE allocations SET resolved_provision_contract_id=? WHERE id=?",
      params: [contractId, allocationId],
    },
    {
      kind: "run",
      sql: `INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,owner_token,locked_until_ms,next_check_at_ms,created_at_ms,updated_at_ms)
       SELECT ?,?,?,?,1,1,controller_epoch,'allocation.provision','test',?,'running',?,'{"executionMode":"docker"}','{"createJournalVersion":1}','owner',?,?,?,? FROM installations WHERE singleton=1`,
      params: [
        operationId,
        allocationId,
        ids.runtimeId,
        ids.revision,
        randomUUID(),
        contractHash,
        now + 60_000,
        now,
        now,
        now,
      ],
    },
  ]);
  const seed = new SQLiteCheckoutStorage(storage).prepareNew(
    receipt.consumerId,
    ticketId,
    {
      imageVersionId: receipt.imageVersionId,
      platform: { kind: "container", os: "linux", architecture: "amd64" },
      digests: ["sha256:" + "a".repeat(64)],
      workspaceSeeds: ["first", "second"].map((name) => ({
        name,
        digests: ["blank:workspace"],
      })),
    },
  );
  const binding = {
    consumerId: receipt.consumerId,
    disks: seed.disks,
    fence: {
      operationId,
      ticketId,
      leaseId,
      allocationId,
      generation: 1,
      controlVersion: 1,
    },
    restoreExecution: "off",
  };
  await storage.batchTransaction([
    ...seed.statements,
    {
      kind: "run",
      sql: "INSERT INTO checkout_storage_ticket_bindings VALUES(?,?,?,?,?,?,?)",
      params: [
        ticketId,
        receipt.consumerId,
        allocationId,
        leaseId,
        operationId,
        JSON.stringify(binding),
        "test-fence",
      ],
    },
  ]);
  const store = new SQLiteOperationStore(storage, { docker: true });
  const first = seed.disks.workspaces[0]!.slotId;
  const second = seed.disks.workspaces[1]!.slotId;
  const create = (name: string, slot?: string) =>
    store.beforeCreate({
      operationId,
      token: "owner",
      operationVersion: 1,
      now,
      effect: {
        kind: "volume",
        name,
        requestHash: contractHash,
        ...(slot === undefined
          ? {}
          : { key: checkoutVolumeCreateEffectKey(slot) }),
      },
    });
  const observe = (
    name: string,
    checkoutSlotId?: string,
    nativeName = name,
    observedAtMs = now,
    readback: Pick<
      Partial<ResourceJournalEntry>,
      "identity" | "cleanupClaim"
    > = {},
  ) =>
    store.recordResource({
      id: name,
      nodeId: ids.nodeId,
      allocationId,
      generation: 1,
      kind: "volume",
      ownership: "owned",
      identity: {
        ...identity,
        installationId: ids.installationId,
        allocationId,
        operationId,
        runtimeIdentityId: ids.runtimeId,
        connectionRevisionId: ids.revision,
        ...readback.identity,
      },
      observedAtMs,
      details: { checkoutSlotId, nativeName, contractHash },
      ...(readback.cleanupClaim && { cleanupClaim: readback.cleanupClaim }),
    });
  const blocked = { code: "STORAGE_CAS_FAILED" };
  const resources = () => store.cleanupResources(allocationId, 1);
  const effects = async () =>
    JSON.parse(
      (await storage.get<{ effects: string }>(
        "SELECT json_extract(result_json,'$.createEffects') effects FROM operations WHERE id=?",
        [operationId],
      ))!.effects,
    );

  expect(await store.unknownCreateEffects(allocationId)).toBe(false);
  await expect(observe("first", first)).rejects.toMatchObject(blocked);
  expect(await resources()).toEqual([]);
  await create("legacy");
  await observe("legacy");
  await create("first", first);
  await observe("first", first);
  expect(await store.unknownCreateEffects(allocationId)).toBe(false);
  await observe("first", first, "first", now + 1000);
  await expect(create("first", first)).rejects.toMatchObject(blocked);
  await create("second", second);
  await expect(observe("first", second, "second")).rejects.toMatchObject(
    blocked,
  );
  await expect(observe("foreign", second)).rejects.toMatchObject(blocked);
  await expect(observe("first")).rejects.toMatchObject(blocked);
  expect(await effects()).toMatchObject({
    volume: { state: "observed", resourceId: "legacy" },
    [checkoutVolumeCreateEffectKey(first)]: {
      state: "observed",
      resourceId: "first",
      observedAtMs: now,
    },
    [checkoutVolumeCreateEffectKey(second)]: { state: "unknown" },
  });
  expect((await resources()).map((item) => item.id).sort()).toEqual([
    "first",
    "legacy",
  ]);
  expect(await store.unknownCreateEffects(allocationId)).toBe(true);

  await storage.run(
    "UPDATE operations SET state='unknown',owner_token=NULL,locked_until_ms=NULL WHERE id=?",
    [operationId],
  );
  const cleanupId = randomUUID();
  const cleanupToken = "return-worker";
  await new SQLiteTicketTerminationStore(storage).cancelAllocated({
    operationId: cleanupId,
    ticketId,
    consumerId: receipt.consumerId,
    phase: "ready",
    generation: 1,
    version: 1,
    now,
    reason: "consumer_release",
    retention: { mode: "checkout" },
  });
  const claim = await store.claimOperation({
    operationId: cleanupId,
    token: cleanupToken,
    installationId: ids.installationId,
    epoch: Number(ids.epoch),
    now,
  });
  expect(claim).toMatchObject({
    controlVersion: 2,
    intent: { returnLeaseId: leaseId },
  });
  const cleanupClaim = {
    operationId: cleanupId,
    token: cleanupToken,
    version: claim!.version,
  };
  const returnReadback = { identity: { controlVersion: 2 }, cleanupClaim };
  const observeReturn = (readback = returnReadback) =>
    observe("second", second, "second", now + 1000, readback);
  await expect(create("late", randomUUID())).rejects.toMatchObject(blocked);
  await expect(observe("second", second)).rejects.toMatchObject(blocked);
  await expect(
    observe("second", second, "second", now, {
      identity: { controlVersion: 2 },
    }),
  ).rejects.toMatchObject(blocked);
  await expect(
    observeReturn({ ...returnReadback, identity: { controlVersion: 3 } }),
  ).rejects.toMatchObject(blocked);
  await expect(
    observeReturn({
      ...returnReadback,
      cleanupClaim: { ...cleanupClaim, version: cleanupClaim.version - 1 },
    }),
  ).rejects.toMatchObject(blocked);
  await expect(
    observeReturn({
      ...returnReadback,
      cleanupClaim: { ...cleanupClaim, token: "old-worker" },
    }),
  ).rejects.toMatchObject(blocked);
  await expect(
    observe("first", second, "second", now, returnReadback),
  ).rejects.toMatchObject(blocked);
  const wrongLeaseCleanupId = randomUUID();
  await storage.run(
    `INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,owner_token,locked_until_ms,version,next_check_at_ms,created_at_ms,updated_at_ms)
     SELECT ?,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,?,state,request_hash,json_set(intent_json,'$.returnLeaseId',?),owner_token,locked_until_ms,version,next_check_at_ms,created_at_ms,updated_at_ms
       FROM operations WHERE id=?`,
    [wrongLeaseCleanupId, randomUUID(), randomUUID(), cleanupId],
  );
  await expect(
    observeReturn({
      ...returnReadback,
      cleanupClaim: { ...cleanupClaim, operationId: wrongLeaseCleanupId },
    }),
  ).rejects.toMatchObject(blocked);
  expect(await store.unknownCreateEffects(allocationId)).toBe(true);
  await observe("first", first, "first", now + 1000, returnReadback);
  await observeReturn();
  await observeReturn();
  expect(await store.unknownCreateEffects(allocationId)).toBe(false);
  expect(await resources()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: "first",
        details: expect.objectContaining({ checkoutSlotId: first }),
      }),
      expect.objectContaining({
        id: "second",
        details: expect.objectContaining({ checkoutSlotId: second }),
        ownership: expect.objectContaining({ operationId, controlVersion: 1 }),
      }),
    ]),
  );
  await storage.run(
    "UPDATE allocations SET cleanup_status='complete',observed_state='absent' WHERE id=?",
    [allocationId],
  );
  await expect(observeReturn()).rejects.toMatchObject(blocked);
});

async function projectAuditFixture() {
  const { storage, receipt } = await seeded();
  const ids = await storage.get<{
    machineId: string;
    nodeId: string;
    runtimeId: string;
    revision: string;
    artifactId: string;
    networkRevisionId: string;
    epoch: bigint;
    installation: string;
  }>(
    "SELECT n.machine_id machineId,n.id nodeId,n.runtime_identity_id runtimeId,r.id revision,a.id artifactId,p.id networkRevisionId,i.controller_epoch epoch,i.installation_id installation FROM nodes n JOIN provider_connection_revisions r ON r.verified_runtime_identity_id=n.runtime_identity_id JOIN image_artifacts a ON a.image_version_id=? JOIN network_profile_revisions p ON p.profile_id=? CROSS JOIN installations i LIMIT 1",
    [receipt.imageVersionId, receipt.networkProfileId],
  );
  if (!ids) throw Error("missing test node");
  const { ticketId, allocationId } = await seedLease(storage, receipt, ids);
  const operationId = randomUUID(),
    networkId = randomUUID(),
    now = Date.now(),
    cid = "a".repeat(64),
    peer = "b".repeat(64),
    wire = "c".repeat(64);
  const original = {
    workloadId: cid,
    peerId: peer,
    wireId: wire,
    replacementId: randomUUID(),
  };
  const details = { projectPeerId: peer, projectWireId: wire };
  const snapshot = JSON.stringify({
    objects: [{ kind: "container", id: cid, ownership: "owned", details }],
  });
  const owner = {
    ...identity,
    installationId: ids.installation,
    allocationId,
    operationId,
    runtimeIdentityId: ids.runtimeId,
    connectionRevisionId: ids.revision,
  };
  const binding = {
    workloadId: cid,
    peerContainerId: peer,
    allocationId,
    generation: 1,
    nodeId: ids.nodeId,
    isolated: { port: 51944 },
    address: "100.111.2.3",
    publicKey: "original",
    fqdn: "host.test",
    keyRemoved: true,
    peerId: "original-netbird",
  };
  const container = {
    state: "observed",
    resourceId: cid,
    peer: { state: "observed", name: "hitchlet-peer-" + cid, resourceId: peer },
    wire: { state: "observed", name: "hitchlet-wire-" + cid, resourceId: wire },
  };
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "UPDATE allocations SET actual_resources_json=? WHERE id=?",
      params: [snapshot, allocationId],
    },
    {
      kind: "run",
      sql: "INSERT INTO operations(id,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,dedup_key,state,request_hash,intent_json,result_json,owner_token,locked_until_ms,next_check_at_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,1,1,?,'allocation.provision','test',?,'succeeded',?,?,?,'owner',?,?,?,?)",
      params: [
        operationId,
        allocationId,
        ids.runtimeId,
        ids.revision,
        ids.epoch,
        randomUUID(),
        "a".repeat(64),
        JSON.stringify({ executionMode: "docker" }),
        JSON.stringify({
          createJournalVersion: 1,
          integrity: { state: "checking" },
          createEffects: { container },
        }),
        now + 60000,
        now,
        now,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO managed_networks(id,owner_consumer_id,name,lifetime,gateway_id,group_id,created_at_ms,admission,transport) VALUES(?,?,'test','while_in_use','gateway','group',?,'project','endpoint')",
      params: [networkId, receipt.consumerId, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO managed_network_members(ticket_id,network_id,state,address,endpoint_json) VALUES(?,?,'attached',?,?)",
      params: [ticketId, networkId, binding.address, JSON.stringify(binding)],
    },
  ]);
  const store = new SQLiteOperationStore(storage, { docker: true });
  const observe = (facts: Record<string, unknown>) =>
    store.recordResource({
      allocationId,
      generation: 1,
      nodeId: ids.nodeId,
      id: cid,
      ownership: "owned",
      kind: "container",
      identity: owner,
      observedAtMs: now,
      details: facts,
    });
  await observe(details);
  const claim = {
    operationId,
    allocationId,
    generation: 1,
    ticketId,
    ticketVersion: 1,
    controlVersion: 1,
    operationVersion: 1,
    token: "owner",
    epoch: Number(ids.epoch),
    integritySnapshot: snapshot,
    project: { nodeId: ids.nodeId },
  };
  const read = async () => {
    const row = await storage.get<{
      c: string;
      d: string;
      b: string;
      s: string;
    }>(
      "SELECT json_extract(o.result_json,'$.createEffects.container') c,r.details_json d,m.endpoint_json b,a.actual_resources_json s FROM operations o JOIN allocations a ON o.allocation_id=a.id JOIN managed_resources r ON r.allocation_id=a.id JOIN managed_network_members m ON m.ticket_id=a.ticket_id WHERE o.id=?",
      [operationId],
    );
    return {
      container: JSON.parse(row!.c),
      details: JSON.parse(row!.d),
      binding: JSON.parse(row!.b),
      snapshot: row!.s,
    };
  };
  return { storage, store, claim, observe, original, read, binding, now };
}
it("rotates only the original Docker pair under CAS and retains archived receipts across replacements", async () => {
  const { store, claim, original, read, binding, now } =
    await projectAuditFixture();
  for (const [i, p, w] of [
    [1, "d", "e"],
    [2, "f", "1"],
  ] as const) {
    const next = { ...original, newPeerId: p.repeat(64) },
      final = { ...next, newWireId: w.repeat(64) };
    const begin = () =>
      store.replaceProject(claim, { ...original, step: "begin" }, now);
    const attempts = await Promise.allSettled([begin(), begin()]);
    expect(attempts.map((x) => x.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect((await read()).details).toEqual({
      projectReplacementId: original.replacementId,
    });
    expect(await store.unknownCreateEffects(claim.allocationId)).toBe(true);
    await store.replaceProject(claim, { ...next, step: "peer" }, now);
    expect((await read()).details.projectPeerId).toBe(next.newPeerId);
    await expect(
      store.replaceProject(claim, { ...final, step: "commit" }, now),
    ).rejects.toThrow();
    await store.replaceProject(claim, { ...next, step: "wire" }, now);
    expect(await store.unknownCreateEffects(claim.allocationId)).toBe(true);
    expect((await read()).binding.peerContainerId).toBe(original.peerId);
    await store.replaceProject(claim, { ...final, step: "commit" }, now);
    const after = await read();
    expect(after.container.replacements).toHaveLength(i);
    expect(after.container.replacements.at(-1).wire.resourceId).toBe(
      original.wireId,
    );
    expect(after.binding).toEqual({
      ...binding,
      peerContainerId: next.newPeerId,
    });
    expect(after.details).toEqual({
      projectPeerId: next.newPeerId,
      projectWireId: final.newWireId,
      projectReplacementId: original.replacementId,
    });
    expect(JSON.parse(after.snapshot).objects[0].details).toEqual(
      after.details,
    );
    expect(await store.unknownCreateEffects(claim.allocationId)).toBe(false);
    Object.assign(original, {
      peerId: next.newPeerId,
      wireId: final.newWireId,
      replacementId: randomUUID(),
    });
    claim.integritySnapshot = after.snapshot;
  }
});
it.each(["peer", "wire"])(
  "admits exact late %s cleanup evidence without changing the member after withdrawal",
  async (missing) => {
    const { store, storage, observe, read, claim, original, binding, now } =
      await projectAuditFixture();
    const next = { ...original, newPeerId: "d".repeat(64) };
    await expect(
      store.replaceProject(
        { ...claim, epoch: claim.epoch + 1 },
        { ...original, step: "begin" },
        now,
      ),
    ).rejects.toThrow();
    await store.replaceProject(claim, { ...original, step: "begin" }, now);
    if (missing === "wire") {
      await store.replaceProject(claim, { ...next, step: "peer" }, now);
      await store.replaceProject(claim, { ...next, step: "wire" }, now);
    }
    await storage.run(
      "UPDATE allocations SET desired_state='absent',control_version=2 WHERE id=?",
      [claim.allocationId],
    );
    await expect(
      store.replaceProject(
        claim,
        missing === "wire"
          ? { ...next, step: "commit", newWireId: "e".repeat(64) }
          : { ...next, step: "peer" },
        now,
      ),
    ).rejects.toThrow();
    const facts = {
      projectPeerId: next.newPeerId,
      ...(missing === "wire" && { projectWireId: "e".repeat(64) }),
    };
    await expect(
      observe({ ...facts, projectReplacementId: randomUUID() }),
    ).rejects.toThrow();
    expect(await store.unknownCreateEffects(claim.allocationId)).toBe(true);
    await expect(
      observe({
        ...facts,
        projectReplacementId: original.replacementId,
        ...(missing === "peer"
          ? { projectPeerId: original.peerId }
          : { projectWireId: original.wireId }),
      }),
    ).rejects.toThrow();
    await observe({ ...facts, projectReplacementId: original.replacementId });
    expect(await store.unknownCreateEffects(claim.allocationId)).toBe(false);
    expect((await read()).binding).toEqual(binding);
    expect((await read()).details).toMatchObject(facts);
  },
);

it("rejects stale audit identity, past deadlines and a changed endpoint at commit with no partial rotation", async () => {
  const { store, storage, claim, original, read, now } =
    await projectAuditFixture();
  for (const change of [
    { ticketVersion: 99 },
    { token: "expired" },
    { operationVersion: 9 },
    { controlVersion: 2 },
    { project: { nodeId: "other" } },
    { integritySnapshot: "{}" },
  ]) {
    await expect(
      store.replaceProject(
        { ...claim, ...change },
        { ...original, step: "begin" },
        now,
      ),
    ).rejects.toThrow();
  }
  const next = { ...original, newPeerId: "e".repeat(64) };
  await store.replaceProject(claim, { ...original, step: "begin" }, now);
  await store.replaceProject(claim, { ...next, step: "peer" }, now);
  await store.replaceProject(claim, { ...next, step: "wire" }, now);
  const commit = () =>
    store.replaceProject(
      claim,
      { ...next, step: "commit", newWireId: "f".repeat(64) },
      now,
    );
  await storage.run("UPDATE leases SET expires_at_ms=? WHERE ticket_id=?", [
    now + 1000,
    claim.ticketId,
  ]);
  await expect(
    store.replaceProject(
      claim,
      { ...next, step: "commit", newWireId: "f".repeat(64) },
      now + 1001,
    ),
  ).rejects.toThrow();
  await storage.run(
    "UPDATE leases SET expires_at_ms=renew_until_ms WHERE ticket_id=?",
    [claim.ticketId],
  );
  await storage.run(
    "UPDATE managed_network_members SET endpoint_json=json_set(endpoint_json,'$.publicKey','changed') WHERE ticket_id=?",
    [claim.ticketId],
  );
  const before = await read();
  await expect(commit()).rejects.toThrow();
  expect(await read()).toEqual(before);
  expect(await store.unknownCreateEffects(claim.allocationId)).toBe(true);
});

it("rolls back both child receipts if the last allocation write fails", async () => {
  const { store, storage, claim, original, read, now } =
    await projectAuditFixture();
  const next = { ...original, newPeerId: "e".repeat(64) };
  await store.replaceProject(claim, { ...original, step: "begin" }, now);
  await store.replaceProject(claim, { ...next, step: "peer" }, now);
  await store.replaceProject(claim, { ...next, step: "wire" }, now);
  const before = await read();
  await storage.run(
    "CREATE TRIGGER reject_switch BEFORE UPDATE OF actual_resources_json ON allocations BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  await expect(
    store.replaceProject(
      claim,
      { ...next, step: "commit", newWireId: "f".repeat(64) },
      now,
    ),
  ).rejects.toThrow();
  expect(await read()).toEqual(before);
});
