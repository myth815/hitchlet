import { fixtureSeedLogto } from "./fixtures/logto.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { SQLiteOperationStore } from "@hitchlet/sqlite/execution";
import { TicketLifecycleEvents } from "@hitchlet/tickets";
import type { Statement } from "@hitchlet/sqlite/protocol";
import {
  SQLiteHitchletTicketLedger,
  SQLiteTicketStore,
} from "@hitchlet/sqlite/tickets";
import { loadConfig } from "../src/bootstrap/config.js";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { createConsumerTicketLifecycle } from "../src/bootstrap/sqlite/consumer-ticket-lifecycle.js";
import { createLeaseService } from "../src/bootstrap/sqlite/leases.js";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { sqliteController } from "../src/bootstrap/sqlite/serving.js";
import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { buildApp } from "../src/bootstrap/storage.js";
import { ControllerBackgroundLoops } from "../src/entrypoints/background/controller-lanes.js";
import { ManagedNetworks } from "../src/workflows/manage-network/managed-networks.js";
import { reserveWaitingTickets } from "../src/workflows/provision-environment/scheduling.js";

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (cleanup.length) await cleanup.pop()!();
});

async function installEngines(
  count: number,
  recoveryState?: () => "ready" | "recovering",
) {
  const root = await mkdtemp(join(tmpdir(), "hitchlet-capacity-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await openStorage(root);
  cleanup.push(() => db.close());
  const user = await fixtureSeedLogto(
    db,
    root,
    await initializeSimulatorLedger(db),
  );
  const seed = await db.get<{
    id: string;
    machine_id: string;
    pool_id: string;
    runtime_identity_id: string;
  }>("SELECT id,machine_id,pool_id,runtime_identity_id FROM nodes");
  const installation = await db.get<{ installation_id: string }>(
    "SELECT installation_id FROM installations",
  );
  if (!seed || !installation)
    throw new Error("Simulator installation is incomplete");
  const nodeIds = [seed.id];
  const now = Date.now();
  const statements: Statement[] = [];
  const add = (sql: string, params: Array<string | number>) =>
    statements.push({ kind: "run", sql, params, expectChanges: 1 });
  for (let i = 1; i < count; i++) {
    const node = randomUUID(),
      machine = randomUUID(),
      pool = randomUUID();
    const runtime = randomUUID(),
      connection = randomUUID(),
      revision = randomUUID();
    nodeIds.push(node);
    add(
      "INSERT INTO machines(id,name,usage_mode,host_os,architecture,admission,observed_power,labels_json,created_at_ms,updated_at_ms) SELECT ?,?,usage_mode,host_os,architecture,admission,observed_power,labels_json,?,? FROM machines WHERE id=?",
      [machine, "fixture-" + i, now, now, seed.machine_id],
    );
    add(
      "INSERT INTO capacity_pools(id,machine_id,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,created_at_ms,updated_at_ms) SELECT ?,?,total_cpu_millis,total_memory_mib,total_scratch_mib,system_cpu_millis,system_memory_mib,system_scratch_mib,?,? FROM capacity_pools WHERE id=?",
      [pool, machine, now, now, seed.pool_id],
    );
    add(
      "INSERT INTO runtime_identities(id,backend_kind,native_kind,native_id,created_at_ms) VALUES(?,'docker','docker_engine',?,?)",
      [runtime, "fixture-" + i, now],
    );
    add(
      "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,'docker',?,?,?)",
      [connection, runtime, now, now],
    );
    add(
      "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,1,'simulator://local','simulator',?,?,?,?)",
      [
        revision,
        connection,
        runtime,
        now,
        JSON.stringify({ executionMode: "simulator" }),
        now,
      ],
    );
    add("UPDATE provider_connections SET current_revision_id=? WHERE id=?", [
      revision,
      connection,
    ]);
    add(
      "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,admission,observed_health,capabilities_json,config_json,observed_at_ms,created_at_ms,updated_at_ms) SELECT ?,?,name,backend_kind,?,?,?,admission,observed_health,capabilities_json,config_json,?,?,? FROM nodes WHERE id=?",
      [node, machine, connection, runtime, pool, now, now, now, seed.id],
    );
  }
  add(
    "UPDATE consumers SET authorization_json=json_set(authorization_json,'$.nodeIds',json(?)),quota_json=json_set(quota_json,'$.maxQueuedTickets',80,'$.maxActiveTickets',80,'$.maxResources.cpuMillis',40000,'$.maxResources.memoryMiB',60000) WHERE id=?",
    [JSON.stringify(nodeIds), user.consumerId],
  );
  await db.batchTransaction(statements);
  const simulator = new PersistentSimulator(join(root, "external"));
  const app = await buildApp(
    loadConfig({
      DATA_DIR: root,
      HITCHLET_LOGTO_FILE: user.logto.configFile,
      GUI_DIR: root,
      SIMULATOR_DATA_DIR: join(root, "external"),
      EXECUTION_MODE: "simulator",
      LOG_LEVEL: "silent",
    }),
    { storage: db, ...(recoveryState && { recoveryState }) },
  );
  cleanup.push(() => app.close());
  const tickets = createTicketService({
    storage: db,
    installationId: installation.installation_id,
  });
  const headers = { authorization: "Bearer " + user.consumerToken };
  async function submit(cpuMillis: number, nodeId?: string) {
    const result = await app.inject({
      method: "POST",
      url: "/v1/tickets",
      headers: { ...headers, "idempotency-key": randomUUID() },
      payload: {
        image: { versionId: user.imageVersionId },
        resources: { cpuMillis, memoryMiB: 512, scratchMiB: 1 },
        networkProfileId: user.networkProfileId,
        lease: { requestedSeconds: 900, maximumLifetimeSeconds: 1800 },
        ...(nodeId && { allowedNodeIds: [nodeId] }),
      },
    });
    expect(result.statusCode, result.body).toBe(202);
    if (typeof result.headers.location !== "string")
      throw new Error("Missing Ticket Location");
    return result.headers.location;
  }
  return {
    root,
    db,
    seed,
    user,
    nodeIds,
    app,
    headers,
    tickets,
    simulator,
    submit,
    installationId: installation.installation_id,
  };
}

it("reads 100 machines once per failed pass and changes the public reason only when facts change", async () => {
  const { db, tickets, submit, seed } = await installEngines(100);
  for (let i = 0; i < 4; i++) await submit(1800);
  await db.run("UPDATE nodes SET observed_health='degraded'");
  const gets = vi.spyOn(db, "get"),
    alls = vi.spyOn(db, "all"),
    writes = vi.spyOn(db, "run");
  const versions = () =>
    db.all(
      "SELECT id,version,updated_at_ms,scheduling_reason_json FROM tickets ORDER BY id",
    );
  async function failedPass(expectedWrites: number) {
    gets.mockClear();
    alls.mockClear();
    writes.mockClear();
    expect(await tickets.reserveNext()).toBeNull();
    expect(
      gets.mock.calls.filter(([sql]) => sql.includes("AS material")),
    ).toHaveLength(100);
    expect(
      alls.mock.calls.filter(
        ([sql]) =>
          sql.includes("AS node_version") && sql.includes("FROM nodes n"),
      ),
    ).toHaveLength(1);
    expect(
      writes.mock.calls.filter(([sql]) =>
        sql.includes("SET scheduling_reason_json="),
      ),
    ).toHaveLength(expectedWrites);
  }
  await failedPass(4);
  const previous = await versions();
  await failedPass(0);
  expect(await versions()).toEqual(previous);
  await db.run("UPDATE nodes SET observed_health='healthy' WHERE id=?", [
    seed.id,
  ]);

  // Change the host after the final admission read and before the SQLite write lock.
  const commit = db.commitFoundationTicket.bind(db);
  vi.spyOn(db, "commitFoundationTicket").mockImplementationOnce(
    async (write) => {
      await db.run(
        "UPDATE machines SET admission='disabled',version=version+1 WHERE id=?",
        [seed.machine_id],
      );
      return commit(write);
    },
  );
  expect(await tickets.reserveNext()).toBeNull();
  expect(await db.get("SELECT count(*) AS n FROM allocations")).toEqual({
    n: 0n,
  });
  expect(await versions()).not.toEqual(previous);

  await db.run(
    "UPDATE machines SET admission='enabled',version=version+1 WHERE id=?",
    [seed.machine_id],
  );
  const contenders = await Promise.all([
    tickets.reserveNext(),
    tickets.reserveNext(),
  ]);
  expect(contenders.filter(Boolean)).toHaveLength(1);
  expect(
    await db.get(
      "SELECT count(*) AS n,sum(cpu_millis) AS cpu FROM capacity_claims WHERE state<>'released'",
    ),
  ).toEqual({ n: 1n, cpu: 1800n });
});

it("keeps candidate authorization, requested amounts and observation time distinct", async () => {
  const { db, tickets, seed, user } = await installEngines(1);
  await tickets.refreshSimulatorFixtureObservation();
  const store = new SQLiteTicketStore(db, new SQLiteHitchletTicketLedger(db));
  const now = Date.now(),
    pass = store.forSchedulingPass(now);
  const machine = await db.get<{ site_id: string }>(
    "SELECT site_id FROM machines WHERE id=?",
    [seed.machine_id],
  );
  const scope = {
    imageVersion: user.imageVersionId,
    providers: ["docker"],
    siteIds: [machine!.site_id],
    nodeIds: [seed.id],
    machineIds: [seed.machine_id],
    architectures: ["amd64"],
    kind: "container",
  };
  const [node] = await pass.schedulingCandidates(scope);
  expect(node?.nodeId).toBe(seed.id);
  expect(
    await pass.schedulingCandidates({ ...scope, nodeIds: [randomUUID()] }),
  ).toEqual([]);
  const gets = vi.spyOn(db, "get");
  const small = { cpuMillis: 100, memoryMiB: 512, scratchMiB: 1 };
  expect((await pass.machineAdmission(node!, now, small)).reasonCodes).toEqual(
    [],
  );
  expect(
    (await pass.machineAdmission(node!, now, { ...small, cpuMillis: 5000 }))
      .reasonCodes,
  ).toContain("capacity_exhausted");
  expect(
    gets.mock.calls.filter(([sql]) => sql.includes("AS material")),
  ).toHaveLength(1);
  await db.run("UPDATE machines SET admission='disabled' WHERE id=?", [
    seed.machine_id,
  ]);
  expect(
    (await pass.machineAdmission(node!, now + 1, small)).reasonCodes,
  ).toContain("machine_admission_blocked");
});

it.each(["tart", "hyperv"] as const)(
  "applies the Controller Engine width to %s composition",
  async (mode) => {
    const f = await installEngines(1);
    await f.submit(500);
    await f.submit(500);
    expect(await reserveWaitingTickets(f.tickets)).toBe(2);
    const key = join(f.root, "master.key");
    await writeFile(key, Buffer.alloc(32), { mode: 0o600 });
    const controller = await sqliteController(
      f.db,
      loadConfig({
        DATA_DIR: f.root,
        HITCHLET_SECRET_KEY_FILE: key,
        EXECUTION_MODE: mode,
        ENGINE_IO_CONCURRENCY: "1",
      }),
      new TicketLifecycleEvents(),
      buildApp,
    );
    const options = {
      installationId: f.installationId,
      controllerEpoch: 1,
      secrets: controller.secrets!,
      enabledExecutionMode: [mode, "simulator"] as const,
      otherExecutionProviders: { simulator: f.simulator },
    };
    const composition =
      mode === "hyperv"
        ? controller.execution.createHyperVExecutionComposition(options)
        : controller.execution.createTartExecutionComposition(options);
    if ("close" in composition) cleanup.push(composition.close);
    const release = Promise.withResolvers<void>();
    const create = f.simulator.create.bind(f.simulator);
    const calls = vi
      .spyOn(f.simulator, "create")
      .mockImplementation(async (plan, journal) => {
        await release.promise;
        return create(plan, journal);
      });
    const work = composition.worker.reconcileOperations();
    try {
      await vi.waitFor(() => expect(calls).toHaveBeenCalled());
      expect(
        await f.db.get(
          "SELECT count(*) AS n FROM operations WHERE kind='allocation.provision' AND state='running'",
        ),
      ).toEqual({ n: 1n });
    } finally {
      release.resolve();
      expect(await work).toBe(2);
    }
    expect(calls).toHaveBeenCalledTimes(2);
  },
);

it("drains more than 32 provisions, admits later work on a free Engine and returns every allocation", async () => {
  const f = await installEngines(8);
  const urls: string[] = [];
  for (let i = 0; i < 40; i++) urls.push(await f.submit(500, f.nodeIds[i % 8]));
  expect(await reserveWaitingTickets(f.tickets)).toBe(40);
  const signal = new AbortController().signal;
  const worker = createOperationWorker({
    engineIoConcurrency: 2,
    storage: f.db,
    installationId: f.installationId,
    execution: f.simulator,
    cleanupLane: signal,
    integrityLane: signal,
  });
  const gate = Promise.withResolvers<void>();
  const create = f.simulator.create.bind(f.simulator);
  let slowCalls = 0;
  const creates = vi
    .spyOn(f.simulator, "create")
    .mockImplementation(async (plan, journal) => {
      if (plan.identity.runtimeIdentityId === f.seed.runtime_identity_id) {
        slowCalls++;
        await gate.promise;
      }
      return create(plan, journal);
    });
  const advancing = worker.reconcileOperations();
  try {
    await vi.waitFor(
      async () =>
        expect(
          await f.db.get(
            "SELECT count(*) AS n FROM tickets WHERE phase='ready'",
          ),
        ).toEqual({ n: 35n }),
      { timeout: 5000 },
    );
    expect(slowCalls).toBe(2);
    urls.push(await f.submit(500, f.nodeIds[1]));
    expect(await reserveWaitingTickets(f.tickets)).toBe(1);
    expect(await worker.reconcileOperations()).toBe(1);
  } finally {
    gate.resolve();
    expect(await advancing).toBe(40);
  }
  expect(creates).toHaveBeenCalledTimes(41);
  const leases = createLeaseService(f.db);
  await createConsumerTicketLifecycle(f.db, leases).reconcile();
  await leases.reconcilePending();
  for (const url of urls) {
    const closing = await f.app.inject({
      method: "PATCH",
      url,
      headers: { ...f.headers, "idempotency-key": randomUUID() },
      payload: { desiredState: "closed" },
    });
    expect(closing.statusCode, closing.body).toBe(202);
  }
  const cleanups = await Promise.all([
    worker.reconcileCleanupLane(),
    worker.reconcileCleanupLane(),
  ]);
  expect(cleanups.reduce((a, b) => a + b, 0)).toBe(41);
  expect(
    await f.db
      .get(`SELECT (SELECT count(*) FROM tickets WHERE phase='released') AS returned,
    (SELECT count(*) FROM capacity_claims WHERE state<>'released') AS holds,
    (SELECT count(*) FROM managed_resources WHERE observed_state='present') AS resources`),
  ).toEqual({ returned: 41n, holds: 0n, resources: 0n });
}, 15000);

it("admits an ordinary ticket while remote network cleanup is blocked and drains one pass on shutdown", async () => {
  let ready = false;
  const f = await installEngines(1, () => (ready ? "ready" : "recovering"));
  const controller = await sqliteController(
    f.db,
    loadConfig({
      DATA_DIR: f.root,
      SIMULATOR_DATA_DIR: join(f.root, "external"),
      EXECUTION_MODE: "simulator",
    }),
    new TicketLifecycleEvents(),
    buildApp,
  );
  const stop = new AbortController();
  const worker = controller.execution.createOperationWorker({
    installationId: f.installationId,
    execution: f.simulator,
    cleanupLane: stop.signal,
  });
  const remote = Promise.withResolvers<void>();
  const network = vi
    .spyOn(ManagedNetworks.prototype, "reconcile")
    .mockImplementation(() => remote.promise);
  const local = vi.fn(() => worker.reconcileAllocationCleanup());
  const failure = vi.fn();
  const loops = new ControllerBackgroundLoops({
    refreshObservations: async () => undefined,
    reconcile: async () => undefined,
    reconcileProvision: () => worker.reconcileOperations(),
    reconcileCleanup: local,
    reconcileNetworks: () => controller.reconcileManagedNetworks(stop.signal),
    reconcileLeaseIntents: async () => undefined,
    onCleanupSuccess: () => {
      ready = true;
    },
    onLeaseSuccess: () => undefined,
    onReconcileSuccess: () => undefined,
    onFailure: failure,
    reconcileIntervalMs: 20,
  });
  try {
    loops.start();
    await vi.waitFor(() => {
      expect(local.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(ready).toBe(true);
    });
    await f.submit(500);
    expect(network).toHaveBeenCalledExactlyOnceWith(stop.signal);
    expect(failure).not.toHaveBeenCalled();
    stop.abort();
    const closing = loops.close();
    let closed = false;
    void closing.then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(network).toHaveBeenCalledOnce();
  } finally {
    remote.resolve();
    await loops.close();
  }
});

it("rescans independent execution while recovery and health retain the original pending outcome", async () => {
  vi.useFakeTimers();
  const startup = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const failure = new Error("original provider failed");
  const healthy = vi.fn();
  const failed = vi.fn();
  const schedule = vi.fn(async () => {
    await startup.promise;
    return 0;
  });
  const provision = vi
    .fn(async () => 0)
    .mockImplementationOnce(async () => {
      await blocked.promise;
      return 1;
    });
  const loops = new ControllerBackgroundLoops({
    refreshObservations: async () => {},
    reconcile: schedule,
    reconcileProvision: provision,
    reconcileLeaseIntents: async () => {},
    onReconcileSuccess: () => {},
    onLeaseSuccess: () => {},
    onProvisionSuccess: healthy,
    onFailure: failed,
  });
  try {
    loops.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(schedule).toHaveBeenCalledOnce();
    expect(provision).not.toHaveBeenCalled();
    startup.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(provision).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    expect(provision).toHaveBeenCalledTimes(2);
    expect(healthy).not.toHaveBeenCalled();
    blocked.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(failed).toHaveBeenCalledExactlyOnceWith("provision", failure);
    expect(healthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(healthy).toHaveBeenCalledOnce();
  } finally {
    startup.resolve();
    blocked.resolve();
    await loops.close();
  }
});

it("covers 1,000 due cursors on the first tick and revisits each at its next eligible tick", async () => {
  vi.useFakeTimers();
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE ready(id TEXT PRIMARY KEY,nextDue INTEGER NOT NULL);
    CREATE VIEW operations AS SELECT id,1 AS version,id AS allocation_id,1 AS control_version,'allocation.provision' AS kind,'{"executionMode":"docker"}' AS intent_json,json_object('integrity',json_object('nextCheckAtMs',nextDue)) AS result_json,'succeeded' AS state FROM ready;
    CREATE VIEW allocations AS SELECT id,id AS ticket_id,1 AS control_version,printf('engine-%03d',CAST(id AS INTEGER)%100) AS runtime_identity_id,'present' AS desired_state FROM ready;
    CREATE VIEW tickets AS SELECT id,'ready' AS phase FROM ready;
    CREATE VIEW hyperv_ubuntu_bases AS SELECT id AS allocation_id,NULL AS release_requested_at_ms FROM ready WHERE 0;`);
  const insert = db.prepare("INSERT INTO ready VALUES(?,0)");
  db.transaction(() => {
    for (let i = 0; i < 1000; i++) insert.run(String(i));
  })();
  const storage = {
    all: async (sql: string, params: unknown[]) =>
      db.prepare(sql).all(...params),
  } as Storage;
  const store = new SQLiteOperationStore(storage, { docker: true });
  const reschedule = db.prepare("UPDATE ready SET nextDue=? WHERE id=?");
  const start = Date.now(),
    scans: Array<{ at: number; due: number }> = [];
  const failure = vi.fn();
  const loops = new ControllerBackgroundLoops({
    refreshObservations: async () => {},
    reconcile: async () => {},
    reconcileLeaseIntents: async () => {},
    onReconcileSuccess: () => {},
    onLeaseSuccess: () => {},
    onFailure: failure,
    reconcileIntegrity: async () => {
      const now = Date.now(),
        due = await store.dueIntegrityAudits(now);
      if (due.length)
        scans.push({
          at: now - start,
          due: new Set(due.map((candidate) => candidate.operationId)).size,
        });
      for (const item of due) reschedule.run(now + 30000, item.operationId);
    },
  });
  try {
    loops.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(scans).toEqual([
      { at: 0, due: 1000 },
      { at: 30000, due: 1000 },
      { at: 60000, due: 1000 },
    ]);
    expect(failure).not.toHaveBeenCalled();
  } finally {
    await loops.close();
    db.close();
  }
});
