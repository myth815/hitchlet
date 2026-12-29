import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectDockerEvidence } from "@hitchlet/contracts/admin";
import {
  ImageCacheWorker,
  type ImageCacheOperationStore,
} from "@hitchlet/images";
import { openStorage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteProviderConnectionStore,
  SQLiteRuntimeBindings,
} from "@hitchlet/sqlite/execution";
import {
  SQLiteImageCacheStore,
  type ClaimedImageCacheOperation,
} from "@hitchlet/sqlite/images";
import type { ImageCacheExecutionPort } from "@hitchlet/images";
import { DockerImageCacheProvider } from "@hitchlet/provider-docker/cache";
import { DockerSshConnections } from "../src/bootstrap/providers/runtime/docker-connections.js";
import { ObservationWorkers } from "../src/workflows/manage-environment/observation-workers.js";

const operation: ClaimedImageCacheOperation = {
  operationId: "op-cache",
  nodeId: "node-cache",
  artifactId: "artifact-cache",
  kind: "image-cache.pull",
  ownerToken: "owner-token",
  version: 2,
  attemptCount: 1,
  controllerEpoch: 3,
  runtimeIdentityId: "runtime-identity",
  nativeEngineId: "engine-id",
  connectionRevisionId: "connection-revision",
  endpointRef: "endpoint-ref",
  providerEndpointId: "endpoint-1",
  secretVersionRef: "secret-ref",
  connectionConfig: {},
  artifactRef: `docker.io/library/tooling@sha256:${"b".repeat(64)}`,
  digest: `sha256:${"b".repeat(64)}`,
  architecture: "amd64",
  sizeMiB: null,
  deleteAttempted: false,
  deleteConfirmed: false,
  deleteImageId: null,
};

afterEach(() => vi.unstubAllGlobals());

function store(overrides: Partial<ImageCacheOperationStore> = {}) {
  return {
    claimDue: vi.fn(async () => [operation]),
    assertCurrent: vi.fn(async () => true),
    pullAllowed: vi.fn(async () => true),
    evictionBlock: vi.fn(async () => undefined),
    recordReady: vi.fn(async () => true),
    recordAbsent: vi.fn(async () => true),
    markDeleteStarted: vi.fn(async () => true),
    markDeleteConfirmed: vi.fn(async () => true),
    finish: vi.fn(async () => undefined),
    finishKnownFailure: vi.fn(async () => undefined),
    ...overrides,
  } satisfies ImageCacheOperationStore;
}

function provider(overrides: Partial<ImageCacheExecutionPort> = {}) {
  let pulled = false;
  const adapter: ImageCacheExecutionPort = {
    inspectLocal: vi.fn(async () =>
      pulled
        ? {
            presence: "present" as const,
            localRef: operation.digest,
            imageId: "sha256:image-id",
            sizeMiB: 17,
            architecture: "amd64",
            os: "linux",
          }
        : { presence: "absent" as const },
    ),
    verifyRegistryManifest: vi.fn(async () => undefined),
    pullPinned: vi.fn(async () => {
      pulled = true;
    }),
    imageInUse: vi.fn(async () => false),
    removePinned: vi.fn(async () => undefined),
    ...overrides,
  };
  return adapter;
}

describe("image cache operation worker", () => {
  it("overlaps independent image reads and keeps the same Engine's operations in order", async () => {
    const first = { ...operation };
    const sameEngine = { ...operation, operationId: "same-engine" };
    const independent = {
      ...operation,
      operationId: "independent",
      nativeEngineId: "second-engine",
    };
    const claims = [first, sameEngine, independent];
    const blocked = Promise.withResolvers<void>();
    const independentCommitted = Promise.withResolvers<void>();
    const reads: string[] = [];
    const db = store({
      claimDue: vi.fn(async () => claims),
      recordReady: vi.fn(async (claim) => {
        if (claim === independent) independentCommitted.resolve();
        return true;
      }),
    });
    const runtime = provider({
      inspectLocal: async (claim) => {
        reads.push(claim.operationId);
        if (claim === first) await blocked.promise;
        return {
          presence: "present",
          localRef: claim.digest,
          imageId: "sha256:image-id",
          sizeMiB: 17,
          architecture: "amd64",
          os: "linux",
        };
      },
    });
    const slots = new ObservationWorkers(3);
    const worker = new ImageCacheWorker(db, runtime, slots);
    try {
      const scan = worker.reconcile();
      await independentCommitted.promise;
      expect(reads).toEqual([first.operationId, independent.operationId]);
      expect(db.claimDue).toHaveBeenCalledWith(3, true);
      blocked.resolve();
      await expect(scan).resolves.toEqual({
        claimed: 3,
        succeeded: 3,
        deferred: 0,
      });
      expect(reads.at(-1)).toEqual(sameEngine.operationId);
    } finally {
      blocked.resolve();
      await slots.close();
    }
  });
  it("advances a second operation on the healthy Engine while the first Engine is pending", async () => {
    const slow = { ...operation, operationId: "slow", nativeEngineId: "a" };
    const first = { ...operation, operationId: "first", nativeEngineId: "b" };
    const second = { ...operation, operationId: "second", nativeEngineId: "b" };
    const blocked = Promise.withResolvers<void>();
    const firstReady = Promise.withResolvers<void>();
    const db = store({
      claimDue: vi
        .fn()
        .mockResolvedValueOnce([slow, first])
        .mockResolvedValueOnce([second]),
      recordReady: vi.fn(async (claim) => {
        if (claim === first) firstReady.resolve();
        return true;
      }),
    });
    const slots = new ObservationWorkers(4);
    const worker = new ImageCacheWorker(
      db,
      provider({
        inspectLocal: async (claim) => {
          if (claim === slow) await blocked.promise;
          return {
            presence: "present",
            localRef: claim.digest,
            imageId: "sha256:fixture",
            sizeMiB: 17,
            architecture: "amd64",
            os: "linux",
          };
        },
      }),
      slots,
    );
    const pending = worker.reconcile();
    try {
      await firstReady.promise;
      // The store write has completed before the next background selection.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await expect(worker.reconcile()).resolves.toEqual({
        claimed: 1,
        succeeded: 1,
        deferred: 0,
      });
      expect(db.claimDue).toHaveBeenLastCalledWith(3, true, ["a"]);
    } finally {
      blocked.resolve();
      await pending;
      await slots.close();
    }
  });

  it("reports a failed retry write after healthy Engine work settles", async () => {
    const slow = { ...operation, operationId: "slow", nativeEngineId: "a" };
    const broken = { ...operation, operationId: "broken", nativeEngineId: "b" };
    const blocked = Promise.withResolvers<void>();
    const retryAttempt = Promise.withResolvers<void>();
    const readFailure = new Error("native observation failed");
    const writeFailure = new Error("retry receipt could not be committed");
    const db = store({
      claimDue: vi.fn(async () => [slow, broken]),
      finish: vi.fn(async () => {
        retryAttempt.resolve();
        throw writeFailure;
      }),
    });
    const slots = new ObservationWorkers(2);
    const worker = new ImageCacheWorker(
      db,
      provider({
        inspectLocal: async (claim) => {
          if (claim === broken) throw readFailure;
          await blocked.promise;
          return {
            presence: "present",
            localRef: claim.digest,
            imageId: "sha256:fixture",
            sizeMiB: 17,
            architecture: "amd64",
            os: "linux",
          };
        },
      }),
      slots,
    );
    const pending = worker.reconcile();
    const result = Promise.allSettled([pending]);
    try {
      await retryAttempt.promise;
      blocked.resolve();
      await expect(pending).rejects.toMatchObject({
        errors: [readFailure, writeFailure],
      });
      expect(db.recordReady).toHaveBeenCalledWith(slow, slow.digest, 17);
    } finally {
      blocked.resolve();
      await result;
      await slots.close();
    }
  });

  it.each(["pull", "evict"] as const)(
    "reports a verified %s receipt write failure even when retry is recorded",
    async (kind) => {
      const claim: ClaimedImageCacheOperation = {
        ...operation,
        kind: kind === "pull" ? "image-cache.pull" : "image-cache.evict",
      };
      const failure = new Error(
        "verified native result could not be committed",
      );
      const failCommit = vi.fn(async () => {
        throw failure;
      });
      const db = store({
        claimDue: async () => [claim],
        ...(kind === "pull"
          ? { recordReady: failCommit }
          : { recordAbsent: failCommit }),
      });
      const runtime = provider({
        inspectLocal: async () =>
          kind === "pull"
            ? {
                presence: "present",
                localRef: claim.digest,
                imageId: "sha256:fixture",
                sizeMiB: 17,
                architecture: "amd64",
                os: "linux",
              }
            : { presence: "absent" },
      });
      const worker = new ImageCacheWorker(db, runtime);
      await expect(worker.reconcile()).rejects.toBe(failure);
      expect(failCommit).toHaveBeenCalledOnce();
      expect(db.finish).toHaveBeenCalledExactlyOnceWith(
        claim.operationId,
        claim.ownerToken,
        "unknown",
        "provider_error",
      );
      expect(runtime.pullPinned).not.toHaveBeenCalled();
      expect(runtime.removePinned).not.toHaveBeenCalled();
    },
  );

  it.each(["pull", "evict"] as const)(
    "distinguishes cache %s receipt failures from a stale owner and recovers the same operation",
    async (kind) => {
      const directory = await mkdtemp(
        join(tmpdir(), "hitchlet-cache-receipt-"),
      );
      const db = await openStorage(directory);
      try {
        const seed = await initializeSimulatorLedger(db);
        let now = Date.now();
        const operationId = randomUUID();
        const initial = kind === "pull" ? "unknown" : "evicting";
        const final = kind === "pull" ? "ready" : "missing";
        await db.run(
          `INSERT INTO operations(id,node_id,runtime_identity_id,connection_revision_id,
            controller_epoch,image_artifact_id,kind,step_key,dedup_key,state,request_hash,
            intent_json,created_at_ms,updated_at_ms,next_check_at_ms)
            SELECT ?,n.id,n.runtime_identity_id,c.current_revision_id,i.controller_epoch,
              a.id,?,?,?,'planned',?,'{}',?,?,?
            FROM installations i JOIN nodes n JOIN provider_connections c ON c.id=n.provider_connection_id
              JOIN image_artifacts a ON a.image_version_id=? WHERE i.singleton=1 LIMIT 1`,
          [
            operationId,
            "image-cache." + kind,
            operationId,
            operationId,
            "a".repeat(64),
            now,
            now,
            now,
            seed.imageVersionId,
          ],
        );
        await db.run(
          `INSERT INTO image_caches(node_id,image_artifact_id,desired_state,observed_state,local_ref,digest_verified_at_ms)
            SELECT o.node_id,o.image_artifact_id,?,?,CASE WHEN o.kind='image-cache.evict' THEN a.content_digest END,
              CASE WHEN o.kind='image-cache.evict' THEN ? END
            FROM operations o JOIN image_artifacts a ON a.id=o.image_artifact_id WHERE o.id=?`,
          [kind === "pull" ? "present" : "absent", initial, now, operationId],
        );
        const store = new SQLiteImageCacheStore(db, () => now, 120_000);
        const [first] = await store.claimDue(1, true);
        expect(first?.operationId).toBe(operationId);
        const settle = (op: ClaimedImageCacheOperation) =>
          kind === "pull"
            ? store.recordReady(op, op.digest, 17)
            : store.recordAbsent(op);
        const status = () => store.operationReceipt(first!.nodeId, operationId);
        for (const [sqlFailure, code] of [
          ["ABORT,'receipt store failed'", "STORAGE_CONSTRAINT"],
          ["IGNORE", "STORAGE_CAS_FAILED"],
        ]) {
          await db.run(
            `CREATE TRIGGER reject_fixture_cache_receipt BEFORE UPDATE OF state ON operations
               WHEN NEW.state='succeeded' BEGIN SELECT RAISE(${sqlFailure}); END`,
          );
          await expect(settle(first!)).rejects.toMatchObject({ code });
          expect(await status()).toMatchObject({
            state: "running",
            cache: { observedState: initial },
          });
          await db.run("DROP TRIGGER reject_fixture_cache_receipt");
        }
        const imageId = "sha256:original-native-image";
        if (kind === "evict") {
          expect(await store.markDeleteStarted(first!, imageId)).toBe(true);
          expect(
            await store.markDeleteStarted(first!, "sha256:other-native-image"),
          ).toBe(false);
          expect(await settle(first!)).toBe(false);
          expect(await status()).toMatchObject({
            state: "running",
            cache: { observedState: "evicting" },
          });
        }
        await db.run(
          "UPDATE installations SET controller_epoch=controller_epoch+1 WHERE singleton=1",
        );
        expect(await settle(first!)).toBe(false);
        await expect(
          store.finish(
            operationId,
            first!.ownerToken,
            "unknown",
            "provider_error",
          ),
        ).resolves.toBeUndefined();
        expect(await status()).toMatchObject({
          state: "running",
          cache: { observedState: initial },
        });
        expect(await store.claimDue(1, true)).toEqual([]);
        const locked = await db.get<{ until: bigint }>(
          "SELECT locked_until_ms AS until FROM operations WHERE id=?",
          [operationId],
        );
        now = Number(locked!.until) + 1;
        const [recovered] = await store.claimDue(1, true);
        expect(recovered).toMatchObject({ operationId, attemptCount: 2 });
        expect(recovered!.ownerToken).not.toBe(first!.ownerToken);
        await expect(
          store.finish(
            operationId,
            first!.ownerToken,
            "unknown",
            "provider_error",
          ),
        ).resolves.toBeUndefined();
        if (kind === "evict") {
          expect(recovered?.deleteImageId).toBe(imageId);
          expect(await settle(recovered!)).toBe(false);
          expect(await store.markDeleteStarted(recovered!, imageId)).toBe(true);
          expect(await store.markDeleteConfirmed(recovered!)).toBe(true);
        }
        expect(await settle(recovered!)).toBe(true);
        expect(await status()).toMatchObject({
          state: "succeeded",
          cache: { observedState: final },
          diagnostic: null,
        });
      } finally {
        await db.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("claims an eligible head from each Engine before filling the global batch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-cache-fairness-"));
    const db = await openStorage(directory);
    try {
      const f = await initializeSimulatorLedger(db);
      const artifact = await db.get<{ id: string }>(
        "SELECT id FROM image_artifacts WHERE image_version_id=?",
        [f.imageVersionId],
      );
      const now = Date.now();
      for (const engine of ["slow", "healthy"]) {
        await db.run(
          "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,'docker','docker_engine',?,?)",
          [engine, engine, now],
        );
        await db.run(
          "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id) VALUES(?,'docker',?)",
          [engine, engine],
        );
        await db.run(
          `INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,
            provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
            VALUES(?,?,1,'ssh://docker.fixture','enrollment',?,?,'{}',?)`,
          [engine, engine, engine, now, now],
        );
      }
      const pending = ["slow-1", "slow-2", "slow-3", "slow-4", "healthy-1"];
      for (const [index, id] of pending.entries()) {
        const engine = id.split("-")[0]!;
        await db.run(
          `INSERT INTO operations(id,installation_id,runtime_identity_id,connection_revision_id,
            controller_epoch,image_artifact_id,kind,step_key,dedup_key,state,request_hash,
            intent_json,created_at_ms,updated_at_ms,next_check_at_ms)
           SELECT ?,installation_id,?,?,controller_epoch,?,'image-cache.pull',?,?,'planned',?,'{}',?,?,?
           FROM installations WHERE singleton=1`,
          [
            id,
            engine,
            engine,
            artifact!.id,
            id,
            id,
            "a".repeat(64),
            now,
            now,
            now - 10 + index,
          ],
        );
      }
      const store = new SQLiteImageCacheStore(db);
      await db.run(`CREATE TRIGGER fail_second_image_claim BEFORE UPDATE OF state ON operations
        WHEN NEW.id='healthy-1' AND NEW.state='running'
        BEGIN SELECT RAISE(ABORT, 'second image claim failed'); END`);
      await expect(store.claimDue(4, true)).rejects.toThrow(
        "SQLite constraint rejected the operation",
      );
      expect(
        await db.get(
          "SELECT state,owner_token FROM operations WHERE id='slow-1'",
        ),
      ).toEqual({
        state: "planned",
        owner_token: null,
      });
      await db.run("DROP TRIGGER fail_second_image_claim");
      await db.run(`INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,
        provider_endpoint_id,config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
        SELECT 'bad-config',connection_id,2,endpoint_ref,provider_endpoint_id,'[]',verified_runtime_identity_id,
          verified_at_ms,evidence_json,created_at_ms FROM provider_connection_revisions WHERE id='healthy'`);
      await db.run(`INSERT INTO operations(id,installation_id,runtime_identity_id,connection_revision_id,
        controller_epoch,image_artifact_id,kind,step_key,dedup_key,state,request_hash,
        intent_json,created_at_ms,updated_at_ms,next_check_at_ms)
        SELECT 'bad-peer',installation_id,runtime_identity_id,'bad-config',controller_epoch,image_artifact_id,
          kind,'bad-peer','bad-peer','planned',request_hash,intent_json,created_at_ms,updated_at_ms,next_check_at_ms-1
        FROM operations WHERE id='healthy-1'`);
      await db.run(`CREATE TRIGGER fail_invalid_image_diagnostic BEFORE UPDATE OF result_json ON operations
        WHEN NEW.id='bad-peer' AND json_extract(NEW.result_json,'$.diagnostic')='artifact_verification_failed'
        BEGIN SELECT RAISE(ABORT,'image diagnostic failed'); END`);
      await expect(store.claimDue(4, true)).rejects.toThrow(
        "SQLite constraint rejected the operation",
      );
      expect(
        await db.get(
          "SELECT state,owner_token FROM operations WHERE id='slow-1'",
        ),
      ).toEqual({
        state: "unknown",
        owner_token: null,
      });
      const independent = await store.claimDue(4, true);
      expect(independent.map(({ operationId }) => operationId)).toEqual([
        "slow-1",
      ]);
      await db.run("DROP TRIGGER fail_invalid_image_diagnostic");
      await db.run(
        `UPDATE operations SET state='cancelled',owner_token=NULL,locked_until_ms=NULL WHERE id='bad-peer'`,
      );
      const claims = [...independent, ...(await store.claimDue(4, true))];
      expect(claims.map(({ operationId }) => operationId)).toEqual([
        "slow-1",
        "healthy-1",
      ]);
      expect(await new SQLiteImageCacheStore(db).claimDue(4, true)).toEqual([]);
      const states = await db.all<{ id: string }>(
        "SELECT id FROM operations WHERE id LIKE 'slow-%' AND state='planned' ORDER BY id",
      );
      expect(states.map(({ id }) => id)).toEqual([
        "slow-2",
        "slow-3",
        "slow-4",
      ]);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("reconciles the original pending eviction after recovery activates a replacement SSH key", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hitchlet-cache-recovery-"));
    const db = await openStorage(directory);
    try {
      const seed = await initializeSimulatorLedger(db);
      const target = await db.get<{
        nodeId: string;
        runtimeId: string;
        nativeId: string;
        connectionId: string;
        artifactId: string;
        digest: string;
      }>(
        `SELECT n.id AS nodeId,n.runtime_identity_id AS runtimeId,i.native_id AS nativeId,
                n.provider_connection_id AS connectionId,a.id AS artifactId,
                a.content_digest AS digest
           FROM nodes n JOIN runtime_identities i ON i.id=n.runtime_identity_id
           JOIN image_artifacts a ON a.image_version_id=?`,
        [seed.imageVersionId],
      );
      if (!target) throw new Error("Missing seeded cache target");
      const artifactRef = `docker.io/library/tooling@${target.digest}`;
      const original = randomUUID();
      const operationId = randomUUID();
      const before = Date.now();
      const facts: DirectDockerEvidence = {
        transport: "ssh",
        engineId: target.nativeId,
        dockerVersion: "29.1.3",
        apiVersion: "1.52",
        minimumApiVersion: "1.44",
        os: "linux",
        architecture: "amd64",
        cpuCount: 4,
        memoryBytes: 4 * 1024 ** 3,
        containerCount: 0,
        unmanagedContainerCount: 0,
      };
      await db.batchTransaction([
        {
          kind: "run",
          sql: "UPDATE image_artifacts SET artifact_ref=? WHERE id=?",
          params: [artifactRef, target.artifactId],
        },
        {
          kind: "run",
          sql: `INSERT INTO provider_connection_revisions(
                  id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,
                  config_json,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms)
                VALUES(?,?,2,'ssh://docker.fixture','enrollment','secret:original','{"transport":"ssh"}',?,?,?,?)`,
          params: [
            original,
            target.connectionId,
            target.runtimeId,
            before,
            JSON.stringify(facts),
            before,
          ],
        },
        {
          kind: "run",
          sql: "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
          params: [original, target.connectionId],
        },
        {
          kind: "run",
          sql: `INSERT INTO operations(id,node_id,runtime_identity_id,connection_revision_id,controller_epoch,
                  image_artifact_id,kind,step_key,dedup_key,state,request_hash,intent_json,created_at_ms,updated_at_ms,next_check_at_ms)
                SELECT ?,?,?,?,controller_epoch,?,'image-cache.evict','fixture',?,'unknown',?,'{}',?,?,?
                  FROM installations WHERE singleton=1`,
          params: [
            operationId,
            target.nodeId,
            target.runtimeId,
            original,
            target.artifactId,
            operationId,
            "a".repeat(64),
            before,
            before,
            before,
          ],
        },
        {
          kind: "run",
          sql: `INSERT INTO image_caches(node_id,image_artifact_id,desired_state,observed_state)
                VALUES(?,?,'absent','evicting')`,
          params: [target.nodeId, target.artifactId],
        },
        {
          kind: "run",
          sql: `UPDATE system_maintenance SET recovery_json=json_object('stage','controls_required') WHERE singleton=1`,
        },
      ]);
      const replacement = await new SQLiteProviderConnectionStore(
        db,
      ).activateDockerSshRevision(original, "secret:replacement", facts);
      const ssh = new DockerSshConnections(
        new SQLiteProviderConnectionStore(db),
        new SQLiteRuntimeBindings(db),
        {
          get: async (): Promise<string> => {
            throw new Error("Unexpected credential read");
          },
        },
      );
      const open = vi
        .spyOn(ssh, "forRuntimeRevision")
        .mockImplementation(async (revisionId) => {
          if (revisionId !== replacement.revisionId)
            throw new Error("Original key revoked");
          return {
            transport: {
              send: async ({ path }): Promise<Response> =>
                path === "info"
                  ? Response.json({ ID: target.nativeId })
                  : Response.json(
                      { message: "No such image" },
                      { status: 404 },
                    ),
            },
          };
        });
      const cacheStore = new SQLiteImageCacheStore(db);
      const worker = new ImageCacheWorker(
        cacheStore,
        new DockerImageCacheProvider((claim) =>
          ssh.forImageCacheOperation(claim),
        ),
      );
      await expect(worker.reconcile()).resolves.toEqual({
        claimed: 1,
        succeeded: 1,
        deferred: 0,
      });
      expect(open).toHaveBeenCalledExactlyOnceWith(replacement.revisionId);
      expect(
        await cacheStore.operationReceipt(target.nodeId, operationId),
      ).toMatchObject({
        state: "succeeded",
        cache: { observedState: "missing" },
      });
      expect(
        await db.get(
          "SELECT connection_revision_id FROM operations WHERE id=?",
          [operationId],
        ),
      ).toEqual({ connection_revision_id: original });
      await expect(
        ssh.forImageCacheOperation({
          ...operation,
          nodeId: target.nodeId,
          nativeEngineId: target.nativeId,
          runtimeIdentityId: target.runtimeId,
          connectionRevisionId: original,
          providerEndpointId: "other-enrollment",
          artifactRef,
          digest: target.digest,
        }),
      ).rejects.toThrow("no current revision");
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("pulls a verified fixed digest without a speculative size budget and records readback", async () => {
    const sql = store();
    const port = provider();
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(port.verifyRegistryManifest).toHaveBeenCalledWith(operation);
    expect(port.pullPinned).toHaveBeenCalledWith(
      operation,
      expect.any(AbortSignal),
    );
    expect(sql.recordReady).toHaveBeenCalledWith(
      operation,
      operation.digest,
      17,
    );
  });

  it("adopts a local exact-digest image only after registry manifest proof and admission recheck", async () => {
    const sql = store();
    const port = provider({
      inspectLocal: vi.fn(async () => ({
        presence: "present" as const,
        localRef: operation.digest,
        imageId: "sha256:image-id",
        sizeMiB: 17,
        architecture: "amd64",
        os: "linux",
      })),
    });
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(port.verifyRegistryManifest).toHaveBeenCalledWith(operation);
    expect(port.pullPinned).not.toHaveBeenCalled();
    expect(sql.pullAllowed).toHaveBeenCalledTimes(2);
    expect(sql.recordReady).toHaveBeenCalledWith(
      operation,
      operation.digest,
      17,
    );
  });

  it("does not adopt an already-local image after admission is disabled", async () => {
    const sql = store({ pullAllowed: vi.fn(async () => false) });
    const port = provider({
      inspectLocal: vi.fn(async () => ({
        presence: "present" as const,
        localRef: operation.digest,
        imageId: "sha256:image-id",
        sizeMiB: 17,
        architecture: "amd64",
        os: "linux",
      })),
    });
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      deferred: 1,
    });
    expect(port.verifyRegistryManifest).not.toHaveBeenCalled();
    expect(sql.recordReady).not.toHaveBeenCalled();
  });

  it("releases eviction fencing only after a fresh, known reference blocker", async () => {
    const evict = { ...operation, kind: "image-cache.evict" as const };
    const sql = store({
      claimDue: vi.fn(async () => [evict]),
      evictionBlock: vi.fn(async () => "cache_referenced" as const),
    });
    const port = provider({
      inspectLocal: vi.fn(async () => ({
        presence: "present" as const,
        localRef: operation.digest,
        imageId: "sha256:image-id",
        sizeMiB: 17,
        architecture: "amd64",
        os: "linux",
      })),
    });
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      deferred: 1,
    });
    expect(port.removePinned).not.toHaveBeenCalled();
    expect(sql.finishKnownFailure).toHaveBeenCalledWith(
      evict,
      "cache_referenced",
      "ready",
    );
  });

  it.each([false, true])(
    "settles an eviction when a reference wins just before native delete (prior attempt=%s)",
    async (previousAttempt) => {
      const evict: ClaimedImageCacheOperation = {
        ...operation,
        kind: "image-cache.evict",
        deleteAttempted: previousAttempt,
        deleteImageId: previousAttempt ? "sha256:image-id" : null,
      };
      const sql = store({
        claimDue: async () => [evict],
        markDeleteStarted: async () => false,
        evictionBlock: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce("cache_referenced"),
      });
      const runtime = provider({
        inspectLocal: async () => ({
          presence: "present",
          localRef: operation.digest,
          imageId: "sha256:image-id",
          sizeMiB: 17,
          architecture: "amd64",
          os: "linux",
        }),
      });
      const worker = new ImageCacheWorker(sql, runtime);
      expect(await worker.reconcile()).toEqual({
        claimed: 1,
        succeeded: 0,
        deferred: 1,
      });
      expect(runtime.removePinned).not.toHaveBeenCalled();
      if (previousAttempt) {
        expect(sql.finish).toHaveBeenCalledExactlyOnceWith(
          evict.operationId,
          evict.ownerToken,
          "unknown",
          "cache_referenced",
        );
        expect(sql.finishKnownFailure).not.toHaveBeenCalled();
      } else {
        expect(sql.finishKnownFailure).toHaveBeenCalledExactlyOnceWith(
          evict,
          "cache_referenced",
          "ready",
        );
        expect(sql.finish).not.toHaveBeenCalled();
      }
    },
  );

  it("does not release an unknown delete after an empty inspect until a fresh delete receipt", async () => {
    const evict: ClaimedImageCacheOperation = {
      ...operation,
      kind: "image-cache.evict",
      deleteAttempted: true,
      deleteImageId: "sha256:image-id",
    };
    const sql = store({ claimDue: vi.fn(async () => [evict]) });
    const port = provider({
      inspectLocal: vi.fn(async () => ({ presence: "absent" as const })),
    });
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(sql.markDeleteStarted).toHaveBeenCalledWith(
      evict,
      evict.deleteImageId,
    );
    expect(port.removePinned).toHaveBeenCalledWith(evict, evict.deleteImageId);
    expect(sql.markDeleteConfirmed).toHaveBeenCalledWith(evict);
    expect(sql.recordAbsent).toHaveBeenCalledWith(evict);
  });

  it("recovers a confirmed absent image without issuing a second delete", async () => {
    const evict: ClaimedImageCacheOperation = {
      ...operation,
      kind: "image-cache.evict",
      deleteAttempted: true,
      deleteConfirmed: true,
      deleteImageId: "sha256:image-id",
    };
    const sql = store({ claimDue: vi.fn(async () => [evict]) });
    const port = provider({
      inspectLocal: vi.fn(async () => ({ presence: "absent" as const })),
    });
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(port.imageInUse).toHaveBeenCalledWith(evict, evict.deleteImageId);
    expect(sql.markDeleteStarted).not.toHaveBeenCalled();
    expect(port.removePinned).not.toHaveBeenCalled();
    expect(sql.recordAbsent).toHaveBeenCalledWith(evict);
  });

  it("keeps the native identity selected before an uncertain delete", async () => {
    const evict: ClaimedImageCacheOperation = {
      ...operation,
      kind: "image-cache.evict",
      deleteAttempted: true,
      deleteImageId: "sha256:original-native-image",
    };
    const sql = store({ claimDue: vi.fn(async () => [evict]) });
    const port = provider({
      inspectLocal: vi.fn(async () => ({
        presence: "present" as const,
        localRef: evict.digest,
        imageId: "sha256:replacement-native-image",
        sizeMiB: 17,
        architecture: "amd64",
        os: "linux",
      })),
    });
    const worker = new ImageCacheWorker(sql, port);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      deferred: 1,
    });
    expect(sql.markDeleteStarted).not.toHaveBeenCalled();
    expect(port.removePinned).not.toHaveBeenCalled();
    expect(sql.finish).toHaveBeenCalledExactlyOnceWith(
      evict.operationId,
      evict.ownerToken,
      "unknown",
      "artifact_verification_failed",
    );
  });

  it.each([false, true])(
    "settles native reference protection with the correct receipt (external tag=%s)",
    async (protectedTag) => {
      const evict: ClaimedImageCacheOperation = {
        ...operation,
        kind: "image-cache.evict",
        deleteAttempted: false,
        deleteConfirmed: false,
        deleteImageId: null,
      };
      let imageInspects = 0;
      let removed = false;
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
          const url = String(input);
          calls.push(`${init?.method ?? "GET"} ${url}`);
          if (url.endsWith("/docker/info"))
            return Response.json({ ID: evict.nativeEngineId });
          if (url.includes("/docker/containers/json?all=1"))
            return Response.json([]);
          if (url.includes("/docker/images/") && init?.method === "GET") {
            imageInspects++;
            if (!removed) {
              return Response.json({
                Id: "sha256:local-image-id",
                RepoDigests: [evict.artifactRef],
                RepoTags: protectedTag
                  ? [evict.artifactRef, "tooling:local-release"]
                  : [evict.artifactRef],
                Architecture: "amd64",
                Os: "linux",
                Size: 17 * 1024 * 1024,
              });
            }
            return Response.json({ message: "No such image" }, { status: 404 });
          }
          if (url.includes("/docker/images/") && init?.method === "DELETE") {
            removed = true;
            return new Response(null, { status: 204 });
          }
          throw new Error("unexpected request");
        }),
      );
      const sql = store({ claimDue: vi.fn(async () => [evict]) });
      const port = new DockerImageCacheProvider(async () => ({
        environmentId: evict.providerEndpointId,
        transport: {
          send: ({ path, method }) =>
            fetch("http://docker.fixture/docker/" + path, { method }),
        },
        engineId: evict.nativeEngineId,
      }));
      const worker = new ImageCacheWorker(sql, port);
      await expect(worker.reconcile()).resolves.toEqual({
        claimed: 1,
        succeeded: protectedTag ? 0 : 1,
        deferred: protectedTag ? 1 : 0,
      });
      expect(sql.markDeleteStarted).toHaveBeenCalledWith(
        evict,
        "sha256:local-image-id",
      );
      if (protectedTag) {
        expect(calls.some((call) => call.startsWith("DELETE "))).toBe(false);
        expect(sql.finishKnownFailure).toHaveBeenCalledWith(
          evict,
          "image_in_use",
          "ready",
        );
        expect(sql.markDeleteConfirmed).not.toHaveBeenCalled();
        expect(sql.recordAbsent).not.toHaveBeenCalled();
        return;
      }
      expect(imageInspects).toBe(3);
      expect(
        calls.some(
          (call) =>
            call.startsWith("DELETE ") &&
            call.includes("?force=false&noprune=true"),
        ),
      ).toBe(true);
      expect(sql.markDeleteConfirmed).toHaveBeenCalledWith(evict);
      expect(sql.recordAbsent).toHaveBeenCalledWith(evict);
    },
  );
});
