import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStorage } from "@hitchlet/sqlite";
import {
  createTicketService,
  type TicketService,
} from "../src/bootstrap/sqlite/tickets.js";
import {
  createTicketQueries,
  type TicketQueries,
} from "../src/bootstrap/sqlite/queries.js";
import { createLeaseService } from "../src/bootstrap/sqlite/leases.js";
import {
  AllocationCreateCalls,
  createOperationWorker,
} from "../src/bootstrap/sqlite/operation-worker.js";
import { ImageCacheWorker } from "@hitchlet/images";
import { ImageValidationService } from "@hitchlet/images";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import type { ImageCacheExecutionPort } from "@hitchlet/images";
import { SQLiteImageValidationStore } from "@hitchlet/sqlite/images";
import { SQLiteImageCacheStore } from "@hitchlet/sqlite/images";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { ControllerBackgroundLoops } from "../src/entrypoints/background/controller-lanes.js";
import {
  reconcileLeaseAndExpiryIntents,
  reconcileTicketScheduling,
} from "../src/workflows/provision-environment/scheduling.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length) await cleanup.pop()!();
});

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function fixture(withRenewal = true) {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-f1-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [resolve("dist/cli/init-simulator.js")],
    { env: { ...process.env, DATA_DIR: dir } },
  );
  const value = (pattern: RegExp) => {
    const result = stdout.match(pattern)?.[1];
    if (!result) throw new Error("Incomplete Simulator fixture");
    return result;
  };
  const consumerId = value(/Consumer ID: (\S+)/);
  const versionId = value(/Image version: (\S+)/);
  const networkProfileId = value(/Network profile: (\S+)/);
  const storage = await openStorage(dir);
  cleanup.push(() => storage.close());
  const installation = await storage.get<{ installation_id: string }>(
    "SELECT installation_id FROM installations WHERE singleton=1",
  );
  if (!installation) throw new Error("Fixture has no installation");
  let current = Date.now();
  const now = () => current;
  const tickets = createTicketService({
    storage,
    installationId: installation.installation_id,
    now,
  });
  const createCalls = new AllocationCreateCalls();
  const worker = createOperationWorker({
    storage,
    installationId: installation.installation_id,
    execution: new PersistentSimulator(join(dir, "external")),
    now,
    createCalls,
  });
  const leases = createLeaseService(storage, now);
  const request: Parameters<TicketService["acquire"]>[2] = {
    image: { versionId },
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 1 },
    networkProfileId,
    lease: { requestedSeconds: 900, maximumLifetimeSeconds: 3600 },
  };
  const accepted = await tickets.acquire(consumerId, "f1-acquire", request);
  await tickets.refreshSimulatorFixtureObservation();
  await tickets.reserveNext();
  await worker.reconcileBeforeScheduling();
  const ready = await createTicketQueries(storage, now).get(
    consumerId,
    accepted.ticketId,
  );
  if (ready?.phase !== "ready" || !ready.lease)
    throw new Error(`Fixture did not become ready: ${JSON.stringify(ready)}`);
  const renewal = withRenewal
    ? await leases.renew(consumerId, accepted.ticketId, "f1-renew", {
        generation: ready.lease.generation,
        expectedLeaseVersion: ready.lease.version,
        requestedTtlSec: 900,
      })
    : undefined;
  if (renewal && renewal.outcome !== "pending")
    throw new Error("Expected renewal to be pending");
  return {
    storage,
    leases,
    worker,
    installationId: installation.installation_id,
    createCalls,
    tickets,
    externalDir: join(dir, "external"),
    now,
    request,
    ticketId: accepted.ticketId,
    consumerId,
    renewalId: renewal?.outcome === "pending" ? renewal.renewal.id : undefined,
    setTime(value: number) {
      current = value;
    },
  };
}

describe("lease decision scheduling alongside slow work", () => {
  it("renews the exact Docker integrity audit and rejects a changed allocation", async () => {
    const f = await fixture(false);
    const operation = await f.storage.get<{
      id: string;
      version: number;
      controller_epoch: number;
      allocation_id: string;
    }>(
      "SELECT o.id,o.version,o.controller_epoch,o.allocation_id FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.provision'",
      [f.ticketId],
    );
    expect(operation).toBeDefined();
    const {
      id: simulatorId,
      version,
      controller_epoch,
      allocation_id,
    } = operation!;
    const id = "fixture-docker-audit";
    await f.storage.run(
      `INSERT INTO operations
      (id,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,
       dedup_key,state,request_hash,intent_json,result_json,version,next_check_at_ms,created_at_ms,updated_at_ms)
      SELECT ?,allocation_id,runtime_identity_id,connection_revision_id,generation,control_version,controller_epoch,kind,step_key,
       ?,state,request_hash,json_set(intent_json,'$.executionMode','docker'),result_json,version,next_check_at_ms,created_at_ms,updated_at_ms
      FROM operations WHERE id=?`,
      [id, id, simulatorId],
    );
    const store = new SQLiteOperationStore(f.storage, { docker: true });
    const now = f.now() + 100;
    const audit = await store.claimIntegrityAudit({
      operationId: id,
      operationVersion: version,
      token: "original-audit",
      epoch: controller_epoch,
      now,
      intervalMs: 30_000,
    });
    expect(audit).toBeDefined();
    await expect(
      store.renewDockerIntegrityAudit(
        id,
        "another-audit",
        audit!.operation.version,
        now + 20_000,
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    await expect(
      store.renewDockerIntegrityAudit(
        id,
        "original-audit",
        audit!.operation.version,
        now + 20_000,
      ),
    ).resolves.toBe(now + 50_000);
    await f.storage.run(
      "UPDATE allocations SET desired_state='absent' WHERE id=?",
      [allocation_id],
    );
    await expect(
      store.renewDockerIntegrityAudit(
        id,
        "original-audit",
        audit!.operation.version,
        now + 25_000,
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
  });

  it("continues Ticket scheduling while integrity observation is waiting", async () => {
    vi.useFakeTimers();
    const audit = deferred();
    const reconcile = vi.fn(async () => {});
    const integrity = vi.fn(() => audit.promise);
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => {},
      reconcile,
      reconcileIntegrity: integrity,
      reconcileLeaseIntents: async () => {},
      onLeaseSuccess: () => {},
      onReconcileSuccess: () => {},
      onFailure: (_, error) => {
        throw error;
      },
    });
    loops.start();
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      expect(integrity).toHaveBeenCalledOnce();
      expect(reconcile).toHaveBeenCalledTimes(5);
    } finally {
      audit.resolve();
      await loops.close();
    }
  });

  it("uses the registered journal capability at claim time and retains it for later recovery", async () => {
    const f = await fixture(false);
    const waiting = await f.tickets.acquire(
      f.consumerId,
      "fresh-provider-policy",
      f.request,
    );
    await f.tickets.refreshSimulatorFixtureObservation();
    await f.tickets.reserveNext();
    const operation = await f.storage.get<{
      id: string;
      allocation_id: string;
      controller_epoch: number;
      intent_json: string;
    }>(
      "SELECT o.id,o.allocation_id,o.controller_epoch,o.intent_json FROM operations o JOIN allocations a ON a.id=o.allocation_id WHERE a.ticket_id=? AND o.kind='allocation.provision'",
      [waiting.ticketId],
    );
    if (!operation) throw new Error("Expected a new provisioning operation");
    const mode = "simulator";
    const journaled = new SQLiteOperationStore(f.storage, { [mode]: true });
    const claimed = await journaled.claimOperation({
      operationId: operation.id,
      installationId: f.installationId,
      epoch: Number(operation.controller_epoch),
      token: "fixture-owner",
      now: f.now(),
    });
    const saved = await f.storage.get<{ intent_json: string }>(
      "SELECT intent_json FROM operations WHERE id=?",
      [operation.id],
    );
    expect(saved?.intent_json).toBe(operation.intent_json);
    expect(claimed?.result).toMatchObject({
      createJournalVersion: 1,
      requiresCreateJournal: 1,
    });
    await f.storage.run(
      "UPDATE operations SET result_json=json_remove(result_json,'$.createJournalVersion') WHERE id=?",
      [operation.id],
    );
    const currentConfiguration = new SQLiteOperationStore(f.storage, {
      [mode]: false,
    });
    await expect(
      currentConfiguration.unknownCreateEffects(operation.allocation_id),
    ).resolves.toBe(true);
  });

  it("delivers a waiting Ticket when image admission retries fail in the same pass", async () => {
    const retry = vi.spyOn(ImageValidationService.prototype, "retryBlocked");
    try {
      const f = await fixture(false);
      const waiting = await f.tickets.acquire(
        f.consumerId,
        "image-retry-isolation",
        f.request,
      );
      const error = new Error(
        "independent image admission could not be recovered",
      );
      retry.mockClear();
      retry.mockRejectedValueOnce(error);
      const onValidationFailure = vi.fn<(error: unknown) => void>();
      await reconcileTicketScheduling(f.worker, f.tickets, onValidationFailure);
      expect(retry).toHaveBeenCalledOnce();
      expect(onValidationFailure).toHaveBeenCalledExactlyOnceWith(error);
      const query = createTicketQueries(f.storage, f.now);
      expect(await query.get(f.consumerId, waiting.ticketId)).toMatchObject({
        phase: "ready",
      });
    } finally {
      retry.mockRestore();
    }
  });

  it("runs expiry reconciliation after a pending renewal fails and rethrows the original error", async () => {
    const calls: string[] = [];
    const failure: Error = new Error("renewal failed");

    await expect(
      reconcileLeaseAndExpiryIntents(
        {
          async reconcilePending(): Promise<number> {
            calls.push("renewal");
            throw failure;
          },
        },
        {
          async reconcileExpiries(): Promise<number> {
            calls.push("expiry");
            return 0;
          },
        },
        {
          async reconcile(): Promise<void> {
            calls.push("automatic");
          },
        },
      ),
    ).rejects.toBe(failure);
    expect(calls).toEqual(["automatic", "renewal", "expiry"]);
  });

  it("reports every lease reconciliation error in execution order", async () => {
    const calls: string[] = [];
    const automaticFailure: Error = new Error("automatic lease failed");
    const renewalFailure: Error = new Error("renewal failed");
    const expiryFailure: Error = new Error("expiry failed");
    const pass: Promise<void> = reconcileLeaseAndExpiryIntents(
      {
        async reconcilePending(): Promise<number> {
          calls.push("renewal");
          throw renewalFailure;
        },
      },
      {
        async reconcileExpiries(): Promise<number> {
          calls.push("expiry");
          throw expiryFailure;
        },
      },
      {
        async reconcile(): Promise<void> {
          calls.push("automatic");
          throw automaticFailure;
        },
      },
    );

    await expect(pass).rejects.toBeInstanceOf(AggregateError);
    await expect(pass).rejects.toHaveProperty("errors", [
      automaticFailure,
      renewalFailure,
      expiryFailure,
    ]);
    expect(calls).toEqual(["automatic", "renewal", "expiry"]);
  });

  it("rolls back a failed SQLite renewal while committing a later decision and an expired Ticket", async () => {
    const f = await fixture();
    expect(await f.leases.reconcilePending()).toBe(1);
    const second = await f.tickets.acquire(
      f.consumerId,
      "f1-second",
      f.request,
    );
    await f.tickets.refreshSimulatorFixtureObservation();
    expect(await f.tickets.reserveNext()).toMatchObject({
      ticketId: second.ticketId,
    });
    await f.worker.reconcileBeforeScheduling();
    const queued = await f.tickets.acquire(
      f.consumerId,
      "f1-expired",
      f.request,
    );
    const queries: TicketQueries = createTicketQueries(f.storage, f.now);
    const firstReady = await queries.get(f.consumerId, f.ticketId);
    const secondReady = await queries.get(f.consumerId, second.ticketId);
    if (!firstReady?.lease || !secondReady?.lease)
      throw new Error("Expected both fixture leases to be ready");

    const ordinary = await f.leases.renew(
      f.consumerId,
      f.ticketId,
      "f1-ordinary",
      {
        generation: firstReady.lease.generation,
        expectedLeaseVersion: firstReady.lease.version,
        requestedTtlSec: 1_200,
      },
    );
    f.setTime(f.now() + 1);
    const firstUse = await f.leases.renew(
      f.consumerId,
      second.ticketId,
      "f1-second-claim",
      {
        generation: secondReady.lease.generation,
        expectedLeaseVersion: secondReady.lease.version,
        requestedTtlSec: 900,
      },
    );
    if (ordinary.outcome !== "pending" || firstUse.outcome !== "pending")
      throw new Error("Expected both fixture decisions to be pending");
    await f.storage.run("UPDATE tickets SET queue_deadline_ms=? WHERE id=?", [
      f.now(),
      queued.ticketId,
    ]);
    await f.storage.run(`
      CREATE TRIGGER fail_ordinary_renewal_event BEFORE INSERT ON events
      WHEN NEW.event_type='lease.renewed' AND EXISTS (
        SELECT 1 FROM lease_renewals WHERE id=json_extract(NEW.payload_json,'$.renewalId') AND is_initial_claim=0
      )
      BEGIN SELECT RAISE(ABORT,'forced ordinary renewal event failure'); END
    `);

    await expect(
      reconcileLeaseAndExpiryIntents(f.leases, f.worker),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });

    expect(await queries.get(f.consumerId, f.ticketId)).toMatchObject({
      lease: firstReady.lease,
    });
    expect(
      await f.leases.get(f.consumerId, f.ticketId, ordinary.renewal.id),
    ).toMatchObject({ state: "pending" });
    expect(
      await f.storage.get(
        "SELECT state FROM operations WHERE id=(SELECT operation_id FROM lease_renewals WHERE id=?)",
        [ordinary.renewal.id],
      ),
    ).toEqual({ state: "planned" });
    expect(
      await f.leases.get(f.consumerId, second.ticketId, firstUse.renewal.id),
    ).toMatchObject({ state: "confirmed" });
    expect(await queries.get(f.consumerId, queued.ticketId)).toMatchObject({
      phase: "released",
      terminalReason: "queue_timeout",
    });
  });

  it("confirms a real pending renewal while the main Portainer reconciliation is blocked", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    const mainGate = deferred();
    const mainStarted = deferred();
    const leaseFinished = deferred();
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => {
        mainStarted.resolve();
        await mainGate.promise;
      },
      reconcileLeaseIntents: () =>
        reconcileLeaseAndExpiryIntents(f.leases, f.worker),
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: leaseFinished.resolve,
      onFailure: (kind, error) =>
        leaseFinished.reject(new Error(`${kind} failed`, { cause: error })),
      reconcileIntervalMs: 2_000,
    });

    loops.start();
    try {
      await Promise.all([mainStarted.promise, leaseFinished.promise]);
      const renewal = await f.leases.get(
        f.consumerId,
        f.ticketId,
        f.renewalId!,
      );
      expect(renewal?.state).toBe("confirmed");
      expect(
        await f.storage.get<{ phase: string }>(
          "SELECT phase FROM tickets WHERE id=?",
          [f.ticketId],
        ),
      ).toEqual({ phase: "ready" });
    } finally {
      const closing = loops.close();
      mainGate.resolve();
      await closing;
    }
  });

  it("writes the real lease-expiry cleanup intent while worker I/O is blocked", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    await f.leases.reconcilePending();
    const lease = await f.storage.get<{ expires_at_ms: bigint }>(
      "SELECT expires_at_ms FROM leases WHERE ticket_id=?",
      [f.ticketId],
    );
    if (!lease) throw new Error("Ready ticket has no confirmed lease");
    f.setTime(Number(lease.expires_at_ms));
    const mainGate = deferred();
    const mainStarted = deferred();
    const intentsFinished = deferred();
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => {
        mainStarted.resolve();
        await mainGate.promise;
      },
      reconcileLeaseIntents: async () => {
        await reconcileLeaseAndExpiryIntents(f.leases, f.worker);
        intentsFinished.resolve();
      },
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: (kind, error) => {
        throw new Error(`${kind} failed`, { cause: error });
      },
      reconcileIntervalMs: 2_000,
    });

    loops.start();
    await mainStarted.promise;
    await intentsFinished.promise;

    expect(
      await f.storage.get<{
        phase: string;
        terminal_reason: string;
        cleanup_status: string;
      }>(
        "SELECT phase,terminal_reason,cleanup_status FROM tickets WHERE id=?",
        [f.ticketId],
      ),
    ).toEqual({
      phase: "releasing",
      terminal_reason: "lease_expired",
      cleanup_status: "pending",
    });
    expect(
      await f.storage.get<{ n: bigint }>(
        "SELECT count(*) n FROM operations WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup' AND state='planned'",
        [f.ticketId],
      ),
    ).toEqual({ n: 1n });

    const closing = loops.close();
    mainGate.resolve();
    await closing;
  });

  it("finishes real ticket cleanup while a SQLite cache pull is hung in its own lane", async () => {
    const f = await fixture();
    await f.leases.reconcilePending();
    const lease = await f.storage.get<{ expires_at_ms: bigint }>(
      "SELECT expires_at_ms FROM leases WHERE ticket_id=?",
      [f.ticketId],
    );
    if (!lease) throw new Error("Ready ticket has no lease");
    f.setTime(Number(lease.expires_at_ms));
    await f.tickets.refreshSimulatorFixtureObservation();

    const target = await f.storage.get<{
      node_id: string;
      image_artifact_id: string;
    }>("SELECT node_id,image_artifact_id FROM allocations WHERE ticket_id=?", [
      f.ticketId,
    ]);
    if (!target) throw new Error("Ticket has no allocation for cache fixture");
    const cachePlan = await new SQLiteImageValidationStore(
      f.storage,
      f.now,
    ).prewarmImageCache({
      nodeId: target.node_id,
      artifactId: target.image_artifact_id,
    });
    if (cachePlan.state !== "queued")
      throw new Error(`Expected queued cache pull, got ${cachePlan.state}`);
    const artifact = await f.storage.get<{
      content_digest: string;
      architecture: string;
    }>("SELECT content_digest,architecture FROM image_artifacts WHERE id=?", [
      target.image_artifact_id,
    ]);
    if (!artifact) throw new Error("Cache fixture artifact is missing");

    const cacheGate = deferred();
    const cacheStarted = deferred();
    const pullState = { present: false, calls: 0 };
    const provider: ImageCacheExecutionPort = {
      inspectLocal: async () =>
        pullState.present
          ? {
              presence: "present",
              localRef: artifact.content_digest,
              imageId: "sha256:simulated-cache-image",
              sizeMiB: 8,
              architecture: artifact.architecture as "amd64" | "arm64",
              os: "linux",
            }
          : { presence: "absent" },
      verifyRegistryManifest: async () => undefined,
      pullPinned: async () => {
        pullState.calls++;
        cacheStarted.resolve();
        await cacheGate.promise;
        pullState.present = true;
      },
      imageInUse: async () => false,
      removePinned: async () => undefined,
    };
    const cacheWorker = new ImageCacheWorker(
      new SQLiteImageCacheStore(f.storage, f.now),
      provider,
    );
    const mainStarted = deferred();
    const cleanupFinished = deferred();
    let mainCalls = 0;
    let cacheCalls = 0;
    let backgroundFailure: { kind: string; error: unknown } | undefined;
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => {
        mainCalls++;
        mainStarted.resolve();
        await f.worker.reconcileScheduledWork();
        await f.tickets.reserveNext();
        await f.worker.reconcile();
        const ticket = await f.storage.get<{ phase: string }>(
          "SELECT phase FROM tickets WHERE id=?",
          [f.ticketId],
        );
        if (ticket?.phase === "released") cleanupFinished.resolve();
      },
      reconcileLeaseIntents: () =>
        reconcileLeaseAndExpiryIntents(f.leases, f.worker),
      reconcileCache: async () => {
        cacheCalls++;
        await cacheWorker.reconcile();
      },
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: (kind, error) => {
        backgroundFailure = { kind, error };
      },
      reconcileIntervalMs: 5,
      cacheIntervalMs: 3,
    });

    try {
      loops.start();
      await mainStarted.promise;
      await Promise.race([
        cacheStarted.promise,
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
      expect(pullState.calls).toBe(1);
      await cleanupFinished.promise;
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(cacheCalls).toBeGreaterThan(1);
      expect(pullState.calls).toBe(1);
      expect(mainCalls).toBeGreaterThan(1);
      expect(backgroundFailure).toBeUndefined();
      expect(
        await f.storage.get<{
          phase: string;
          terminal_reason: string;
          cleanup_status: string;
        }>(
          "SELECT phase,terminal_reason,cleanup_status FROM tickets WHERE id=?",
          [f.ticketId],
        ),
      ).toEqual({
        phase: "released",
        terminal_reason: "lease_expired",
        cleanup_status: "complete",
      });
      expect(
        await f.storage.get<{ n: bigint }>(
          "SELECT count(*) n FROM capacity_claims WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND state<>'released'",
          [f.ticketId],
        ),
      ).toEqual({ n: 0n });
      const resourceRoot = join(f.externalDir, "resources");
      const resourceDirs = await readdir(resourceRoot);
      expect(resourceDirs.length).toBeGreaterThan(0);
      for (const name of resourceDirs)
        expect(await readdir(join(resourceRoot, name))).toEqual([
          "revoked.json",
        ]);

      const closing = loops.close();
      let closeFinished = false;
      void closing.then(() => (closeFinished = true));
      await Promise.resolve();
      expect(closeFinished).toBe(false);
      cacheGate.resolve();
      await closing;
      const mainCallsAtClose = mainCalls;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(mainCalls).toBe(mainCallsAtClose);
      expect(cacheCalls).toBeGreaterThan(1);
      expect(pullState.calls).toBe(1);
      expect(pullState.calls).toBe(1);
      expect(
        await new SQLiteImageCacheStore(f.storage, f.now).operationReceipt(
          target.node_id,
          cachePlan.operationId!,
        ),
      ).toMatchObject({ state: "succeeded", kind: "image-cache.pull" });
    } finally {
      cacheGate.resolve();
      await loops.close();
    }
  });

  it("keeps recovery unavailable until the independent cleanup lane succeeds", async () => {
    let mainHealthy = false;
    let cleanupHealthy = false;
    let failCleanup = false;
    let cleanupFailures = 0;
    const mainAfterCleanupFailure = deferred();
    const cleanupFailed = deferred();
    const cleanupRecovered = deferred();
    const initialRecovery = deferred();
    const recoveryState = () =>
      mainHealthy && cleanupHealthy ? "ready" : "unavailable";
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => undefined,
      reconcileCleanup: async () => {
        if (failCleanup) throw new Error("cleanup lane unavailable");
      },
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => {
        mainHealthy = true;
        if (cleanupFailures > 0) mainAfterCleanupFailure.resolve();
        if (recoveryState() === "ready") initialRecovery.resolve();
      },
      onLeaseSuccess: () => undefined,
      onCleanupSuccess: () => {
        cleanupHealthy = true;
        if (cleanupFailures > 0) cleanupRecovered.resolve();
        if (recoveryState() === "ready") initialRecovery.resolve();
      },
      onFailure: (kind, error) => {
        if (kind !== "cleanup")
          throw new Error(`${kind} failed`, { cause: error });
        cleanupFailures++;
        cleanupHealthy = false;
        cleanupFailed.resolve();
      },
      reconcileIntervalMs: 5,
      cleanupIntervalMs: 20,
    });
    loops.start();
    await initialRecovery.promise;
    expect(recoveryState()).toBe("ready");

    failCleanup = true;
    await cleanupFailed.promise;
    await mainAfterCleanupFailure.promise;
    expect(recoveryState()).toBe("unavailable");

    failCleanup = false;
    await cleanupRecovered.promise;
    expect(recoveryState()).toBe("ready");
    await loops.close();
  });

  it("runs one cleanup beside a held create and keeps the same-allocation fence", async () => {
    const f = await fixture(false);
    const lease = await f.storage.get<{ expires_at_ms: bigint }>(
      "SELECT expires_at_ms FROM leases WHERE ticket_id=?",
      [f.ticketId],
    );
    if (!lease) throw new Error("Ready ticket has no confirmed lease");
    f.setTime(Number(lease.expires_at_ms));
    await f.worker.expireDue();
    const allocation = await f.storage.get<{ id: string }>(
      "SELECT id FROM allocations WHERE ticket_id=?",
      [f.ticketId],
    );
    if (!allocation) throw new Error("Expired ticket has no allocation");
    const cleanup = await f.storage.get<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? AND kind='allocation.cleanup'",
      [allocation.id],
    );
    if (!cleanup) throw new Error("Expired ticket has no cleanup intent");
    const ownerA = "held-create-a";
    f.createCalls.enter(`${f.installationId}:${ownerA}`);
    f.createCalls.enter(`${f.installationId}:${allocation.id}`);
    expect(await f.worker.reconcileCleanupLane()).toBe(1);
    expect(
      await f.storage.get<{ state: string; diagnostic: string }>(
        "SELECT state,json_extract(result_json,'$.diagnostic') AS diagnostic FROM operations WHERE id=?",
        [cleanup.id],
      ),
    ).toEqual({ state: "unknown", diagnostic: "create_call_in_flight" });
    f.createCalls.leave(`${f.installationId}:${allocation.id}`);
    f.setTime(Number(lease.expires_at_ms) + 3_000);

    const mainGate = deferred();
    const mainStarted = deferred();
    const cleanupFinished = deferred();
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => {
        mainStarted.resolve();
        await mainGate.promise;
      },
      reconcileCleanup: async () => {
        await f.worker.reconcileCleanupLane();
        const ticket = await f.storage.get<{ phase: string }>(
          "SELECT phase FROM tickets WHERE id=?",
          [f.ticketId],
        );
        if (ticket?.phase === "released") cleanupFinished.resolve();
      },
      reconcileLeaseIntents: async () => undefined,
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: (kind, error) => {
        throw new Error(`${kind} failed`, { cause: error });
      },
      reconcileIntervalMs: 2_000,
    });
    loops.start();
    await mainStarted.promise;
    await cleanupFinished.promise;
    expect(f.createCalls.has(`${f.installationId}:${ownerA}`)).toBe(true);
    expect(
      await f.storage.get<{ phase: string; cleanup_status: string }>(
        "SELECT phase,cleanup_status FROM tickets WHERE id=?",
        [f.ticketId],
      ),
    ).toEqual({ phase: "released", cleanup_status: "complete" });
    const closing = loops.close();
    mainGate.resolve();
    await closing;
    f.createCalls.leave(`${f.installationId}:${ownerA}`);
  });

  it("persists an expired renewal termination intent while main reconciliation remains blocked", async () => {
    const f = await fixture();
    vi.useFakeTimers();
    const mainGate = deferred();
    const mainStarted = deferred();
    const pending = await f.leases.get(f.consumerId, f.ticketId, f.renewalId!);
    if (!pending) throw new Error("Renewal disappeared");
    f.setTime(Date.parse(pending.decisionDeadline));
    const leaseFinished = deferred();
    const loops = new ControllerBackgroundLoops({
      refreshObservations: async () => undefined,
      reconcile: async () => {
        mainStarted.resolve();
        await mainGate.promise;
      },
      reconcileLeaseIntents: async () => {
        await f.leases.reconcilePending();
        leaseFinished.resolve();
      },
      onReconcileSuccess: () => undefined,
      onLeaseSuccess: () => undefined,
      onFailure: (kind, error) => {
        throw new Error(`${kind} failed`, { cause: error });
      },
      reconcileIntervalMs: 2_000,
    });
    loops.start();
    await mainStarted.promise;
    await leaseFinished.promise;

    const lease = await f.storage.get<{ expires_at_ms: bigint }>(
      "SELECT expires_at_ms FROM leases WHERE ticket_id=?",
      [f.ticketId],
    );
    expect(
      lease!.expires_at_ms > BigInt(Date.parse(pending.decisionDeadline)),
    ).toBe(true);
    expect(
      await f.storage.get<{ state: string }>(
        "SELECT state FROM lease_renewals WHERE id=?",
        [f.renewalId!],
      ),
    ).toEqual({ state: "rejected" });
    expect(
      await f.storage.get<{ phase: string; cleanup_status: string }>(
        "SELECT phase,cleanup_status FROM tickets WHERE id=?",
        [f.ticketId],
      ),
    ).toEqual({ phase: "releasing", cleanup_status: "pending" });
    expect(
      await f.storage.get<{ n: bigint }>(
        "SELECT count(*) n FROM operations WHERE allocation_id=(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup' AND state='planned'",
        [f.ticketId],
      ),
    ).toEqual({ n: 1n });

    const closing = loops.close();
    mainGate.resolve();
    await closing;
  });
});

it("continues to reserve Tickets while an unrelated allocation integrity audit is blocked", async () => {
  const audit = deferred();
  const started = deferred();
  const admitted = deferred();
  const reconcileIntegrity = vi.fn(async () => {
    started.resolve();
    await audit.promise;
  });
  const scheduled = vi.fn(async () => undefined);
  let waiting = false;
  const loops = new ControllerBackgroundLoops({
    refreshObservations: async () => undefined,
    reconcile: () =>
      reconcileTicketScheduling(
        {
          reconcileScheduledWork: async () => 0,
          reconcileOperations: async () => {
            await scheduled();
            return 0;
          },
        },
        {
          reserveNext: async () => {
            if (waiting) admitted.resolve();
            return null;
          },
        },
      ),
    reconcileIntegrity,
    reconcileLeaseIntents: async () => undefined,
    onReconcileSuccess: () => undefined,
    onLeaseSuccess: () => undefined,
    onFailure: vi.fn(),
  });
  loops.start();
  try {
    await started.promise;
    waiting = true;
    await admitted.promise;
    expect(reconcileIntegrity).toHaveBeenCalledOnce();
    expect(scheduled).toHaveBeenCalled();
  } finally {
    audit.resolve();
    await loops.close();
  }
});
