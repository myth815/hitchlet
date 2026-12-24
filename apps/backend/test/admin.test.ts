import {
  seedDockerConnection,
  seedDockerHost,
} from "./fixtures/native-docker.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "@hitchlet/sqlite";
import { AdminService } from "../src/workflows/manage-platform/inventory-admin.js";
import {
  SQLiteHyperVAdminStore,
  SQLiteMachineNodeStore,
} from "@hitchlet/sqlite/inventory";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { ImageCacheWorker, ImageValidationService } from "@hitchlet/images";
import {
  SQLiteAdminReadStore,
  SQLiteImageCacheStore,
  SQLiteImagePublicationStore,
  SQLiteImageValidationStore,
  SQLiteValidationStore,
  type ImageCacheOperationReceipt,
} from "@hitchlet/sqlite/images";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import {
  SQLiteProfileRevocationStore,
  SQLiteProfileStore,
} from "@hitchlet/sqlite/administration";
import { InventoryHyperVQualification } from "@hitchlet/inventory";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import { ProfileGrantRevocationPolicy } from "@hitchlet/resources/profile-revocation";
import { ImagePublishingService } from "../src/workflows/manage-platform/image-publishing.js";

const dirs: string[] = [];
const dbs: Awaited<ReturnType<typeof openStorage>>[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-admin-"));
  dirs.push(dir);
  const db = await openStorage(dir);
  dbs.push(db);
  const adminId = randomUUID(),
    now = Date.now();
  await db.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO policies(id,name,kind,config_json,created_at_ms,updated_at_ms) VALUES(?,'test admin','consumer','{}',?,?)",
      params: [randomUUID(), now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,'test admin','human','admin',?,?,?,?)",
      params: [
        adminId,
        JSON.stringify({
          imageIds: [],
          nodeIds: "all",
          networkProfileIds: [],
          storageProfileIds: [],
        }),
        JSON.stringify({ maxQueuedTickets: 10 }),
        now,
        now,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
      params: [randomUUID(), now],
    },
  ]);
  await db.run(
    "INSERT INTO platform_network_deny_revisions(id,revision,management_deny_rules_json,reason,created_by_consumer_id,created_at_ms) VALUES(?,1,'[]','test baseline',?,?)",
    [randomUUID(), adminId, now],
  );
  return { dir, db, adminId };
}
afterEach(async () => {
  await Promise.all(
    dbs.splice(0).map((db) => db.close().catch(() => undefined)),
  );
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
const evidence = (engineId: string) => ({
  engineId,
  dockerVersion: "29.5.2",
  apiVersion: "1.54",
  minimumApiVersion: "1.40",
  os: "linux" as const,
  architecture: "amd64" as const,
  transport: "ssh" as const,
  cpuCount: 8,
  memoryBytes: 16 * 1024 ** 3,
  containerCount: 2,
  unmanagedContainerCount: 2,
});
const secret = `secret:${"a".repeat(32)}`;

function createAdminService(
  db: Awaited<ReturnType<typeof openStorage>>,
  dockerFactsForRevision?: () => Promise<{
    engineId: string;
    dockerVersion: string;
    apiVersion: string;
    minimumApiVersion: string;
    os: "linux";
    architecture: "amd64";
    transport: "ssh";
    cpuCount: number;
    memoryBytes: number;
    containerCount: number;
    unmanagedContainerCount: number;
  }>,
) {
  const now = Date.now;
  const machineNodes = new SQLiteMachineNodeStore(db, now);
  const images = new SQLiteImageValidationStore(db, now);
  return new AdminService({
    machines: machineNodes,
    nodes: machineNodes,
    hyperV: new SQLiteHyperVAdminStore(
      db,
      now,
      new InventoryHyperVQualification(hyperVTemplateProofMatches),
    ),
    profiles: new SQLiteProfileStore(db, now),
    profileRevocations: new SQLiteProfileRevocationStore(
      db,
      now,
      new ProfileGrantRevocationPolicy(),
    ),
    connections: new SQLiteProviderConnectionStore(db, now),
    images,
    imageReads: new SQLiteAdminReadStore(db),
    imageCacheReads: new SQLiteImageCacheStore(db, now),
    validations: new ImageValidationService(
      new SQLiteValidationStore(db, now),
      now,
    ),
    publishing: new ImagePublishingService(
      new SQLiteImagePublicationStore(db, now),
      now,
    ),
    now,
    dockerFactsForRevision,
  });
}

describe("Native Docker administration and image validation", () => {
  it("keeps validation unavailable without verified capabilities and prevents concurrent over-reservation", async () => {
    const { dir, db, adminId } = await fixture();
    const service = createAdminService(db, async () => ({
      ...evidence("engine-validation"),
      containerCount: 0,
      unmanagedContainerCount: 0,
    }));
    const connection = await seedDockerConnection(
      db,
      evidence("engine-validation"),
      secret,
    );
    const machine = await service.createMachine({
      name: "Lab",
      hostOs: "linux",
      architecture: "amd64",
      capacity: { cpuMillis: 3500, memoryMiB: 3500, scratchMiB: 3500 },
      operatorId: adminId,
    });
    await seedDockerHost(db, connection.identity, machine.id);
    const node = await service.registerNode({
      name: "Docker experiment",
      machineId: machine.id,
      connectionId: connection.connectionId,
      operatorId: adminId,
    });
    expect(node).toMatchObject({
      admission: "disabled",
      observedHealth: "unknown",
      offline: false,
    });
    const blockedProfile = await service.createProfile("network", {
      name: "baseline",
      config: {
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        ipv6: "disabled",
      },
      authorizedConsumerIds: [adminId],
    });
    const draft = await service.createDraft({
      name: "tooling",
      version: "1",
      architecture: "amd64",
      artifactRef: `docker.io/library/tooling@sha256:${"b".repeat(64)}`,
      digest: `sha256:${"b".repeat(64)}`,
      minimumResources: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 1000 },
      bootstrap: {
        mechanism: "entrypoint",
        contractVersion: "1",
        identityReset: true,
      },
      access: {
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        allowedSourceCidrs: ["10.0.0.0/8"],
        discovery: "docker-published-port",
        readiness: "authenticated ssh probe",
      },
      authorizedConsumerIds: [adminId],
    });
    const validationRequest = {
      versionId: draft.versionId,
      imageArtifactId: draft.artifactId,
      nodeId: node.id,
      networkProfileId: blockedProfile.id,
      storage: [],
      resources: {
        request: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 1000 },
        limit: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 1000 },
        scratchEnforcement: "best_effort" as const,
        isolation: "shared_kernel" as const,
        accelerators: [],
      },
      deadlineSeconds: 1800,
      requestedBy: adminId,
    };
    const blocked = await service.scheduleValidation(validationRequest);
    expect(blocked).toMatchObject({
      scheduler: "blocked",
      allocationId: null,
      operationId: null,
    });
    await db.run(
      "UPDATE machines SET admission='enabled',observed_power='on' WHERE id=?",
      [machine.id],
    );
    await db.run(
      "UPDATE nodes SET admission='enabled',observed_health='healthy',observed_at_ms=?,capabilities_json=? WHERE id=?",
      [
        Date.now(),
        JSON.stringify({
          cpuHardLimit: "verified",
          memoryHardLimit: "verified",
          networkPolicyEnforcement: "verified",
          capacity: { cpuMillis: 3500, memoryMiB: 3500, scratchMiB: 3500 },
          verifiedNetworkProfileRevisionIds: [blockedProfile.revisionId],
          architectures: ["amd64"],
          guestOs: ["linux"],
          resourceKinds: ["container"],
          supportedAccess: ["ssh"],
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        node.id,
      ],
    );
    const firstScheduled = await service.scheduleValidation(validationRequest);
    const secondScheduled = await service.scheduleValidation(validationRequest);
    expect(firstScheduled.scheduler).toBe("queued");
    expect(secondScheduled.scheduler).toBe("queued");
    const schedules = await Promise.all(
      [0, 1].map(() => service.scheduleValidation(validationRequest)),
    );
    expect(
      schedules.filter((item) => item.scheduler === "queued"),
    ).toHaveLength(1);
    expect(
      schedules.filter((item) => item.scheduler === "blocked"),
    ).toHaveLength(1);
    const ledger = await db.get<{ n: bigint; cpu: bigint }>(
      "SELECT count(*) n,coalesce(sum(cpu_millis),0) cpu FROM capacity_claims WHERE state IN ('reserved','committed','quarantined')",
    );
    expect(Number(ledger?.n)).toBe(3);
    expect(Number(ledger?.cpu)).toBeLessThanOrEqual(3500);
    const storageProfile = await service.createProfile("storage", {
      name: "unverified local storage",
      protocol: "local",
      config: {
        sourceRef: "/review",
        allowedModes: ["read_only"],
        allowedSubpaths: ["fixture"],
      },
      secretVersionRef: null,
      authorizedConsumerIds: [adminId],
    });
    const secondVersion = await service.createVersion({
      imageId: draft.imageId,
      version: "storage-test",
      architecture: "amd64",
      artifactRef: `docker.io/library/tooling@sha256:${"c".repeat(64)}`,
      digest: `sha256:${"c".repeat(64)}`,
      minimumResources: { cpuMillis: 1000, memoryMiB: 1000, scratchMiB: 1000 },
      requirements: {
        bootstrap: {
          mechanism: "entrypoint",
          contractVersion: "1",
          identityReset: true,
        },
      },
      access: {
        accessProtocols: ["ssh"],
        ports: [22],
        account: "workspace",
        allowedSourceCidrs: ["10.0.0.0/8"],
        discovery: "ssh endpoint",
        readiness: "authenticated ssh probe",
      },
      authorizedConsumerIds: [adminId],
    });
    await expect(
      service.scheduleValidation({
        ...validationRequest,
        versionId: secondVersion.versionId,
        imageArtifactId: secondVersion.artifactId,
        storage: [
          {
            storageProfileId: storageProfile.id,
            authorizedSubpath: "fixture",
            mountPath: "/workspace/input",
            mode: "read_only",
          },
        ],
      }),
    ).rejects.toThrow("Storage revision not verified on Node");
    const cache = await service.prewarmImageCache({
      nodeId: node.id,
      artifactId: draft.artifactId,
    });
    expect(cache).toMatchObject({
      state: "queued",
      digest: `sha256:${"b".repeat(64)}`,
    });
    const cached = await db.get<{
      desired_state: string;
      observed_state: string;
    }>(
      "SELECT desired_state,observed_state FROM image_caches WHERE node_id=? AND image_artifact_id=?",
      [node.id, draft.artifactId],
    );
    expect(cached).toEqual({
      desired_state: "present",
      observed_state: "unknown",
    });
    expect(
      await db.get<{ state: string; kind: string }>(
        "SELECT state,kind FROM operations WHERE id=?",
        [cache.operationId],
      ),
    ).toEqual({ state: "planned", kind: "image-cache.pull" });
    expect(
      await db.get<{ image_artifact_id: string }>(
        "SELECT image_artifact_id FROM operations WHERE id=?",
        [cache.operationId],
      ),
    ).toEqual({ image_artifact_id: draft.artifactId });
    const cacheStore = new SQLiteImageCacheStore(db, () => Date.now());
    const receipt = await cacheStore.operationReceipt(
      node.id,
      cache.operationId,
    );
    expect(receipt).toMatchObject({
      operationId: cache.operationId,
      nodeId: node.id,
      artifactId: draft.artifactId,
      kind: "image-cache.pull",
      state: "planned",
      cache: {
        desiredState: "present",
        observedState: "unknown",
      },
      diagnostic: null,
    } satisfies Partial<ImageCacheOperationReceipt>);
    expect(Object.keys(receipt ?? {}).sort()).toEqual([
      "artifactId",
      "attemptCount",
      "cache",
      "diagnostic",
      "kind",
      "nextCheckAtMs",
      "nodeId",
      "operationId",
      "state",
    ]);
    expect(
      await cacheStore.operationReceipt(randomUUID(), cache.operationId),
    ).toBeUndefined();
    const repeatedCachePlans = await Promise.all(
      [0, 1, 2].map(() =>
        service.prewarmImageCache({
          nodeId: node.id,
          artifactId: draft.artifactId,
        }),
      ),
    );
    expect(
      new Set(repeatedCachePlans.map((item) => item.operationId)).size,
    ).toBe(1);
    expect(
      Number(
        (
          await db.get<{ n: bigint }>(
            "SELECT count(*) n FROM operations WHERE node_id=? AND image_artifact_id=? AND kind='image-cache.pull' AND state IN ('planned','running','unknown')",
            [node.id, draft.artifactId],
          )
        )?.n,
      ),
    ).toBe(1);

    const pinnedCacheTarget = await db.get<{
      runtime_identity_id: string;
      connection_revision_id: string;
    }>(
      "SELECT runtime_identity_id,connection_revision_id FROM operations WHERE id=?",
      [cache.operationId],
    );
    expect(pinnedCacheTarget).toBeDefined();
    let cacheClock = Date.now();
    await db.run(
      "UPDATE installations SET controller_epoch=2 WHERE singleton=1",
    );
    const restartedStore = new SQLiteImageCacheStore(
      db,
      () => cacheClock,
      1_000,
    );
    const [plannedRecovery] = await restartedStore.claimDue();
    expect(plannedRecovery).toMatchObject({
      operationId: cache.operationId,
      kind: "image-cache.pull",
      controllerEpoch: 2,
      runtimeIdentityId: pinnedCacheTarget!.runtime_identity_id,
      artifactId: draft.artifactId,
      digest: `sha256:${"b".repeat(64)}`,
    });
    await db.run(
      "UPDATE installations SET controller_epoch=3 WHERE singleton=1",
    );
    const nextRestartStore = new SQLiteImageCacheStore(
      db,
      () => cacheClock,
      1_000,
    );
    expect(await nextRestartStore.claimDue()).toHaveLength(0);
    expect(await nextRestartStore.assertCurrent(plannedRecovery!)).toBe(false);
    expect(
      await nextRestartStore.recordReady(
        plannedRecovery!,
        `sha256:${"b".repeat(64)}`,
        17,
      ),
    ).toBe(false);

    const originalLock = await db.get<{ locked_until_ms: bigint }>(
      "SELECT locked_until_ms FROM operations WHERE id=?",
      [cache.operationId],
    );
    cacheClock = Number(originalLock!.locked_until_ms) + 1;
    const expiredLeaseStore = new SQLiteImageCacheStore(
      db,
      () => cacheClock,
      1_000,
    );
    const [expiredRecovery] = await expiredLeaseStore.claimDue();
    expect(expiredRecovery).toMatchObject({
      operationId: cache.operationId,
      controllerEpoch: 3,
      runtimeIdentityId: pinnedCacheTarget!.runtime_identity_id,
      connectionRevisionId: pinnedCacheTarget!.connection_revision_id,
      artifactId: draft.artifactId,
      digest: `sha256:${"b".repeat(64)}`,
    });
    expect(expiredRecovery!.ownerToken).not.toBe(plannedRecovery!.ownerToken);
    expect(expiredRecovery!.version).toBeGreaterThan(plannedRecovery!.version);

    const staleEvictionOwner = {
      ...expiredRecovery!,
      kind: "image-cache.evict" as const,
      deleteAttempted: true,
      deleteConfirmed: true,
      deleteImageId: "sha256:deleted-image-id",
    };
    await db.batchTransaction([
      {
        kind: "run",
        sql: `UPDATE operations SET kind='image-cache.evict',state='unknown',owner_token=NULL,
                locked_until_ms=NULL,result_json=json_object('deleteAttempted',1,'deleteConfirmed',1,'deleteImageId',?),
                version=version+1,next_check_at_ms=?,updated_at_ms=? WHERE id=?`,
        params: [
          staleEvictionOwner.deleteImageId,
          cacheClock,
          cacheClock,
          cache.operationId,
        ],
      },
      {
        kind: "run",
        sql: "UPDATE image_caches SET desired_state='absent',observed_state='evicting',local_ref=? WHERE node_id=? AND image_artifact_id=?",
        params: [`sha256:${"b".repeat(64)}`, node.id, draft.artifactId],
      },
      {
        kind: "run",
        sql: "UPDATE installations SET controller_epoch=4 WHERE singleton=1",
      },
    ]);
    const recoveryAfterDeleteUnknown = await new SQLiteImageCacheStore(
      db,
      () => cacheClock,
      1_000,
    ).claimDue();
    expect(recoveryAfterDeleteUnknown).toHaveLength(1);
    expect(recoveryAfterDeleteUnknown[0]).toMatchObject({
      operationId: cache.operationId,
      kind: "image-cache.evict",
      controllerEpoch: 4,
      runtimeIdentityId: pinnedCacheTarget!.runtime_identity_id,
      artifactId: draft.artifactId,
      digest: `sha256:${"b".repeat(64)}`,
      deleteAttempted: true,
      deleteConfirmed: true,
      deleteImageId: "sha256:deleted-image-id",
    });
    expect(
      await expiredLeaseStore.markDeleteConfirmed(staleEvictionOwner),
    ).toBe(false);

    await expect(
      service.planCacheEviction({
        nodeId: node.id,
        artifactId: draft.artifactId,
      }),
    ).rejects.toThrow(/ready cache/);

    const extraVersion = (version: string, digestChar: string) =>
      service.createVersion({
        imageId: draft.imageId,
        version,
        architecture: "amd64",
        artifactRef: `docker.io/library/tooling@sha256:${digestChar.repeat(64)}`,
        digest: `sha256:${digestChar.repeat(64)}`,
        minimumResources: {
          cpuMillis: 1000,
          memoryMiB: 1000,
          scratchMiB: 1000,
        },
        requirements: {
          bootstrap: {
            mechanism: "entrypoint",
            contractVersion: "1",
            identityReset: true,
          },
        },
        access: {
          accessProtocols: ["ssh"],
          ports: [22],
          account: "workspace",
          allowedSourceCidrs: ["10.0.0.0/8"],
          discovery: "ssh endpoint",
          readiness: "authenticated ssh probe",
        },
        authorizedConsumerIds: [adminId],
      });
    const readyCache = async (artifactId: string, digest: string) =>
      db.run(
        "INSERT INTO image_caches(node_id,image_artifact_id,desired_state,observed_state,local_ref,digest_verified_at_ms) VALUES(?,?,'present','ready',?,?)",
        [node.id, artifactId, digest, Date.now()],
      );
    const evictionVersion = await extraVersion("cache-eviction", "d");
    await readyCache(evictionVersion.artifactId, `sha256:${"d".repeat(64)}`);
    const eviction = await service.planCacheEviction({
      nodeId: node.id,
      artifactId: evictionVersion.artifactId,
    });
    expect(eviction.state).toBe("queued");
    expect(
      await service.prewarmImageCache({
        nodeId: node.id,
        artifactId: evictionVersion.artifactId,
      }),
    ).toEqual({ state: "conflict" });
    const conflictToken = `hcl_${"c".repeat(43)}`;
    await db.run(
      "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      [
        randomUUID(),
        adminId,
        conflictToken.slice(0, 12),
        createHash("sha256").update(conflictToken).digest("hex"),
        JSON.stringify([
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ]),
        Date.now(),
      ],
    );
    const conflictApp = await buildApp(loadConfig({ DATA_DIR: dir }), {
      storage: db,
    });
    try {
      const response = await conflictApp.inject({
        method: "POST",
        url: `/v1/nodes/${node.id}/image-cache/prewarm`,
        headers: { authorization: `Bearer ${conflictToken}` },
        payload: { artifactId: evictionVersion.artifactId },
      });
      expect(response.statusCode).toBe(409);
    } finally {
      await conflictApp.close();
    }

    const raceVersion = await extraVersion("cache-reference-race", "e");
    await readyCache(raceVersion.artifactId, `sha256:${"e".repeat(64)}`);
    await db.run(
      "UPDATE capacity_pools SET total_cpu_millis=5000,total_memory_mib=5000,total_scratch_mib=5000 WHERE machine_id=?",
      [machine.id],
    );
    await db.run(
      "UPDATE nodes SET capabilities_json=json_set(capabilities_json,'$.capacity.cpuMillis',5000,'$.capacity.memoryMiB',5000,'$.capacity.scratchMiB',5000) WHERE id=?",
      [node.id],
    );
    let duringGc:
      | Awaited<ReturnType<typeof service.scheduleValidation>>
      | undefined;
    const raceDb = new Proxy(db, {
      get(target, key) {
        if (key === "batchTransaction")
          return async (
            statements: Parameters<typeof db.batchTransaction>[0],
          ) => {
            if (
              statements.some((statement) =>
                statement.sql.includes("'image-cache.evict'"),
              )
            )
              duringGc = await service.scheduleValidation({
                ...validationRequest,
                versionId: raceVersion.versionId,
                imageArtifactId: raceVersion.artifactId,
              });
            return target.batchTransaction(statements);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const racingAdmin = createAdminService(raceDb, async () => ({
      ...evidence("engine-validation"),
      containerCount: 0,
      unmanagedContainerCount: 0,
    }));
    const racingEviction = await racingAdmin.planCacheEviction({
      nodeId: node.id,
      artifactId: raceVersion.artifactId,
    });
    expect(duringGc).toMatchObject({ scheduler: "queued" });
    expect(racingEviction).toEqual({ state: "conflict" });
    expect(
      Number(
        (
          await db.get<{ n: bigint }>(
            "SELECT count(*) n FROM operations WHERE node_id=? AND image_artifact_id=? AND kind='image-cache.evict'",
            [node.id, raceVersion.artifactId],
          )
        )?.n,
      ),
    ).toBe(0);

    const afterPlanVersion = await extraVersion(
      "cache-reference-after-plan",
      "f",
    );
    await readyCache(afterPlanVersion.artifactId, `sha256:${"f".repeat(64)}`);
    const plannedEviction = await service.planCacheEviction({
      nodeId: node.id,
      artifactId: afterPlanVersion.artifactId,
    });
    expect(plannedEviction.state).toBe("queued");
    const lateReference = await service.scheduleValidation({
      ...validationRequest,
      versionId: afterPlanVersion.versionId,
      imageArtifactId: afterPlanVersion.artifactId,
    });
    expect(lateReference).toMatchObject({
      scheduler: "blocked",
      allocationId: null,
      operationId: null,
    });
    expect(
      Number(
        (
          await db.get<{ n: bigint }>(
            "SELECT count(*) n FROM allocations WHERE image_artifact_id=? AND cleanup_status<>'complete'",
            [afterPlanVersion.artifactId],
          )
        )?.n,
      ),
    ).toBe(0);
  });

  it("rejects an admin bearer with restricted scopes at new management routes", async () => {
    const { dir, db } = await fixture();
    const token = `hcl_${"r".repeat(43)}`;
    await db.run(
      "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      [
        randomUUID(),
        (await db.get<{ id: string }>(
          "SELECT id FROM consumers WHERE role='admin'",
        ))!.id,
        token.slice(0, 12),
        createHash("sha256").update(token).digest("hex"),
        JSON.stringify(["tickets:read"]),
        Date.now(),
      ],
    );
    const app = await buildApp(loadConfig({ DATA_DIR: dir }), { storage: db });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/machines",
        headers: { authorization: `Bearer ${token}` },
        payload: {
          name: "forbidden",
          hostOs: "linux",
          architecture: "amd64",
          capacity: { cpuMillis: 1, memoryMiB: 1, scratchMiB: 0 },
        },
      });
      expect(response.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
  it("returns a projected administrator DTO and documents validation from the same request schema", async () => {
    const { dir, db } = await fixture();
    const token = `hcl_${"f".repeat(43)}`;
    const admin = (await db.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
    await db.run(
      "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      [
        randomUUID(),
        admin,
        token.slice(0, 12),
        createHash("sha256").update(token).digest("hex"),
        JSON.stringify([
          "tickets:read",
          "tickets:write",
          "tickets:revoke",
          "images:read",
          "events:read",
        ]),
        Date.now(),
      ],
    );
    await seedDockerConnection(db, evidence("engine-safe-view"), secret);
    const app = await buildApp(loadConfig({ DATA_DIR: dir }), { storage: db });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/provider-connections",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.statusCode).toBe(200);
      const [connection] = response.json() as Array<Record<string, unknown>>;
      expect(connection).toMatchObject({
        backendKind: "docker",
        evidence: { engineId: "engine-safe-view", architecture: "amd64" },
      });
      expect(JSON.stringify(connection)).not.toContain(secret);
      expect(JSON.stringify(connection)).not.toContain("secretVersionRef");
      const openapi = (
        await app.inject({ method: "GET", url: "/v1/openapi.json" })
      ).json();
      expect(
        openapi.paths["/v1/image-versions/{versionId}/validate"].post
          .requestBody.content["application/json"].schema.properties,
      ).toHaveProperty("imageArtifactId");
      expect(openapi.paths["/v1/images"].get).toBeDefined();
      expect(openapi.paths["/v1/images"].post).toBeDefined();
    } finally {
      await app.close();
    }
  });
});
