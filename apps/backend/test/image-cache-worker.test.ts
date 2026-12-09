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
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import {
  SQLiteImageCacheStore,
  type ClaimedImageCacheOperation,
} from "@hitchlet/sqlite/images";
import type { ImageCacheExecutionPort } from "@hitchlet/images";
import { DockerImageCacheProvider } from "@hitchlet/provider-docker/cache";
import { DockerSshConnections } from "../src/bootstrap/providers/runtime/docker-connections.js";
import { ObservationWorkers } from "../src/entrypoints/background/observation-workers.js";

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
    const worker = new ImageCacheWorker(
      db,
      runtime,
      async () => undefined,
      Date.now,
      slots,
    );
    try {
      const scan = worker.reconcile();
      await independentCommitted.promise;
      expect(reads).toEqual([first.operationId, independent.operationId]);
      expect(db.claimDue).toHaveBeenCalledWith(3);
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
      const ssh = new DockerSshConnections(db, {
        get: async (): Promise<string> => {
          throw new Error("Unexpected credential read");
        },
      });
      const open = vi
        .spyOn(ssh, "forRevision")
        .mockImplementation(async (revisionId) => {
          if (revisionId !== replacement.revisionId)
            throw new Error("Original key revoked");
          return {
            send: async ({ path }): Promise<Response> =>
              path === "info"
                ? Response.json({ ID: target.nativeId })
                : Response.json({ message: "No such image" }, { status: 404 }),
          };
        });
      const cacheStore = new SQLiteImageCacheStore(db);
      const worker = new ImageCacheWorker(
        cacheStore,
        new DockerImageCacheProvider((claim) =>
          ssh.forImageCacheOperation(claim),
        ),
        async () => undefined,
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
      ).rejects.toThrow("no current SSH revision");
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("fails closed before a pull without fresh verified disk capacity evidence", async () => {
    const sql = store();
    const port = provider();
    const worker = new ImageCacheWorker(
      sql,
      port,
      async () => undefined,
      () => 100_000,
    );
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      deferred: 1,
    });
    expect(port.verifyRegistryManifest).not.toHaveBeenCalled();
    expect(port.pullPinned).not.toHaveBeenCalled();
    expect(sql.finishKnownFailure).toHaveBeenCalledWith(
      operation,
      "capacity_unverified",
      "missing",
    );
  });

  it("uses receipt freshness despite remote clock skew, verifies the fixed digest and records readback", async () => {
    const sql = store();
    const port = provider();
    const worker = new ImageCacheWorker(
      sql,
      port,
      async () => ({
        verified: true,
        evidenceId: "host-disk-snapshot",
        observedAtMs: 99_999,
        sampledAtMs: 105_000,
        availableMiB: 1200,
        requiredMiB: 800,
        lowWaterMiB: 200,
      }),
      () => 100_000,
    );
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(port.verifyRegistryManifest).toHaveBeenCalledWith(operation);
    expect(port.pullPinned).toHaveBeenCalledWith(operation);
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
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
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
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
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
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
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
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(port.removePinned).toHaveBeenCalledWith(evict);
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
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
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

  it("treats a missing exact-digest image as absent and fails a pull closed without capacity proof", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: URL | RequestInfo) => {
        const url = String(input);
        if (url.endsWith("/docker/info"))
          return Response.json({ ID: operation.nativeEngineId });
        if (url.includes("/docker/images/"))
          return Response.json({ message: "No such image" }, { status: 404 });
        throw new Error("unexpected request");
      }),
    );
    const sql = store();
    const port = new DockerImageCacheProvider(async () => ({
      environmentId: operation.providerEndpointId,
      transport: {
        send: ({ path, method }) =>
          fetch("http://docker.fixture/docker/" + path, { method }),
      },
      engineId: operation.nativeEngineId,
    }));
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 0,
      deferred: 1,
    });
    expect(sql.finishKnownFailure).toHaveBeenCalledWith(
      operation,
      "capacity_unverified",
      "missing",
    );
  });

  it("completes GC after a known exact-image delete and post-delete inspect 404", async () => {
    const evict: ClaimedImageCacheOperation = {
      ...operation,
      kind: "image-cache.evict",
      deleteAttempted: false,
      deleteConfirmed: false,
      deleteImageId: null,
    };
    let imageInspects = 0;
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
          if (imageInspects === 1) {
            return Response.json({
              Id: "sha256:local-image-id",
              RepoDigests: [evict.artifactRef],
              Architecture: "amd64",
              Os: "linux",
              Size: 17 * 1024 * 1024,
            });
          }
          return Response.json({ message: "No such image" }, { status: 404 });
        }
        if (url.includes("/docker/images/") && init?.method === "DELETE")
          return new Response(null, { status: 204 });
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
    const worker = new ImageCacheWorker(sql, port, async () => undefined);
    await expect(worker.reconcile()).resolves.toEqual({
      claimed: 1,
      succeeded: 1,
      deferred: 0,
    });
    expect(imageInspects).toBe(2);
    expect(
      calls.some(
        (call) =>
          call.startsWith("DELETE ") &&
          call.includes("?force=false&noprune=true"),
      ),
    ).toBe(true);
    expect(sql.markDeleteConfirmed).toHaveBeenCalledWith(evict);
    expect(sql.recordAbsent).toHaveBeenCalledWith(evict);
  });
});
