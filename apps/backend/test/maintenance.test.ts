import { fixtureSeedLogto, fixtureSessionHeaders } from "./fixtures/logto.js";
import { SQLiteRecoveryStore } from "@hitchlet/sqlite/maintenance";
import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { createMaintenanceService } from "../src/bootstrap/sqlite/maintenance.js";
import { admissionOpen, restoreLedger } from "@hitchlet/sqlite/maintenance";
import { LocalSecretStore } from "../src/bootstrap/local-secret-store.js";
import {
  restoreBackup as restoreController,
  acceptRecoveryControls,
  approveRecovery,
} from "../dist/workflows/maintain-controller/controller-recovery.js";
import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { createTicketQueries } from "../src/bootstrap/sqlite/queries.js";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import { pruneHistory } from "@hitchlet/sqlite/maintenance";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { recoveryControlVerifier } from "../src/bootstrap/providers/runtime/recovery-control.js";
import { SQLiteImageCacheStore } from "@hitchlet/sqlite/images";
import { SQLiteImageValidationStore } from "@hitchlet/sqlite/images";
import { HitchletClient } from "@hitchlet/sdk";
import { RotatingLog } from "../src/bootstrap/logging/rotating-log.js";
import { SQLiteRuntimeBindings as RecoveryBindings } from "@hitchlet/sqlite/execution";
import { DockerSshConnections } from "../src/bootstrap/providers/runtime/docker-connections.js";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
const restoreBackup = (input: Parameters<typeof restoreController>[0]) =>
  restoreController(input, restoreLedger, LocalSecretStore.open);

const dirs: string[] = [],
  dbs: Storage[] = [],
  apps: Awaited<ReturnType<typeof buildApp>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const db of dbs.splice(0)) await db.close().catch(() => undefined);
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-d23-"));
  dirs.push(dir);
  return dir;
}
async function fixture() {
  const dir = await directory();
  const init = spawnSync(
    process.execPath,
    [join(process.cwd(), "dist/cli/init-simulator.js")],
    { encoding: "utf8", env: { ...process.env, DATA_DIR: dir } },
  );
  expect(init.status, init.stderr).toBe(0);
  const db = await openStorage(dir);
  dbs.push(db);
  const consumer = (await db.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='consumer'",
    ))!.id,
    admin = (await db.get<{ id: string }>(
      "SELECT id FROM consumers WHERE role='admin'",
    ))!.id;
  const image = (await db.get<{ id: string }>("SELECT id FROM images"))!.id,
    network = (await db.get<{ id: string }>("SELECT id FROM network_profiles"))!
      .id,
    installation = (await db.get<{ installation_id: string }>(
      "SELECT installation_id FROM installations",
    ))!.installation_id;
  const users = await fixtureSeedLogto(db, dir, {
    adminId: admin,
    consumerId: consumer,
  });
  const tickets = createTicketService({
    storage: db,
    installationId: installation,
  });
  const worker = createOperationWorker({
    storage: db,
    installationId: installation,
    execution: new PersistentSimulator(join(dir, "runtime")),
  });
  const request = {
    image: { imageId: image, alias: "latest" },
    resources: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 1024 },
    networkProfileId: network,
    lease: { requestedSeconds: 900 },
  };
  return {
    dir,
    db,
    consumer,
    admin,
    token: users.adminToken,
    serviceAdminId: users.serviceAdminId,
    consumerToken: users.consumerToken,
    logto: users.logto,
    tickets,
    worker,
    request,
    installation,
  };
}
describe("D23 operational lifecycle", () => {
  it("creates and replays a backup through the real SDK fetch and Fastify HTTP JSON parser", async () => {
    const f = await fixture(),
      app = await buildApp(
        loadConfig({
          DATA_DIR: f.dir,
          HITCHLET_LOGTO_FILE: f.logto.configFile,
          LOG_LEVEL: "silent",
        }),
        { storage: f.db },
      );
    apps.push(app);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new HitchletClient(address, {
      auth: { kind: "bearer", token: f.token },
    });
    const first = await client.admin.backup("real-http-backup"),
      replay = await client.admin.backup("real-http-backup");
    expect(replay).toEqual(first);
    expect(await client.admin.backups()).toEqual([first]);
    expect(
      await f.db.get(
        "SELECT count(*) n FROM operations WHERE kind='system.backup'",
      ),
    ).toEqual({ n: 1n });
    const invalid = await fetch(`${address}/v1/system/backups`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.token}`,
        "content-type": "application/json",
        "idempotency-key": "invalid-body",
      },
      body: JSON.stringify({ unexpected: true }),
    });
    expect(invalid.status).toBe(422);
    const openapi = (await (
      await fetch(`${address}/v1/openapi.json`)
    ).json()) as {
      paths: Record<
        string,
        {
          post: {
            requestBody: {
              required: boolean;
              content: Record<string, { schema: unknown }>;
            };
          };
        }
      >;
    };
    expect(openapi.paths["/v1/system/backups"]!.post.requestBody).toMatchObject(
      {
        required: true,
        content: {
          "application/json": {
            schema: { type: "object", additionalProperties: false },
          },
        },
      },
    );
  });

  it("online backup includes committed WAL, is checked, and serializes following writes and close", async () => {
    const dir = await directory(),
      db = await openStorage(dir);
    dbs.push(db);
    await db.run("CREATE TABLE proof(id INTEGER PRIMARY KEY,value TEXT)");
    await db.run("INSERT INTO proof VALUES(1,'committed-in-WAL')");
    const file = join(dir, "snapshot.sqlite");
    const backup = db.backup(file),
      write = db.run("INSERT INTO proof VALUES(2,'after-backup')"),
      close = db.close();
    await Promise.all([backup, write, close]);
    const snapshot = new Database(file, { readonly: true });
    expect(snapshot.prepare("SELECT value FROM proof").all()).toEqual([
      { value: "committed-in-WAL" },
    ]);
    expect(snapshot.pragma("integrity_check")).toEqual([
      { integrity_check: "ok" },
    ]);
    snapshot.close();
    const live = await openStorage(dir);
    dbs.push(live);
    expect(await live.get("SELECT count(*) n FROM proof")).toEqual({ n: 2n });
  });
  it("low/full/unknown disk blocks new work while the ordinary cleanup path still releases capacity", async () => {
    const f = await fixture();
    const ticket = await f.tickets.acquire(f.consumer, "before-low", f.request);
    await f.tickets.reserveNext();
    await f.worker.reconcile();
    expect(
      (await createTicketQueries(f.db).get(f.consumer, ticket.ticketId))?.phase,
    ).toBe("ready");
    let free = 50;
    const space = async () => ({ bavail: free, bsize: 1048576 });
    const maintenance = createMaintenanceService(
      f.db,
      f.dir,
      { lowWaterMiB: 100, reserveMiB: 10 },
      Date.now,
      space,
    );
    expect((await maintenance.sampleDisk()).admission).toBe("disk_low");
    expect(await admissionOpen(f.db)).toBe(false);
    expect(await f.tickets.reserveNext()).toBeNull();
    await expect(
      f.tickets.acquire(f.consumer, "during-low", f.request),
    ).rejects.toMatchObject({ code: "STORAGE_MAINTENANCE" });
    await f.tickets.cancel(ticket.ticketId, f.consumer);
    await f.worker.reconcile();
    expect(
      (await createTicketQueries(f.db).get(f.consumer, ticket.ticketId))?.phase,
    ).toBe("released");
    expect(
      await f.db.get(
        "SELECT count(*) n FROM capacity_claims WHERE state<>'released'",
      ),
    ).toEqual({ n: 0n });
    free = 0;
    expect((await maintenance.sampleDisk()).admission).toBe("disk_full");
    await maintenance.maintain();
    expect(await maintenance.backups()).toHaveLength(0);
    const unknown = createMaintenanceService(
      f.db,
      f.dir,
      { lowWaterMiB: 100, reserveMiB: 10 },
      Date.now,
      async () => {
        throw new Error("unavailable");
      },
    );
    expect((await unknown.sampleDisk()).admission).toBe("disk_unknown");
    free = 200;
    expect((await maintenance.sampleDisk()).admission).toBe("open");
    expect(await admissionOpen(f.db)).toBe(true);
  });
  it("restores a real temporary database in isolation, rejects old credentials, and requires explicit takeover and approval", async () => {
    const dir = await directory();
    const original = await openStorage(dir);
    dbs.push(original);
    const { adminId } = await initializeSimulatorLedger(original);
    await original.run(
      "INSERT INTO consumer_credentials(id,consumer_id,token_prefix,token_hash,scopes_json,created_at_ms) VALUES(?,?,?,?,?,?)",
      [
        randomUUID(),
        adminId,
        "historical-prefix",
        "historic-fingerprint",
        "[]",
        Date.now(),
      ],
    );
    const f = { dir, db: original, admin: adminId };
    const maintenance = createMaintenanceService(f.db, f.dir);
    const view = await maintenance.backup();
    const target = await directory(),
      restored = await restoreBackup({
        backupFile: join(f.dir, "backups", `${view.id}.sqlite`),
        destination: target,
        oldControllerStopped: true,
      });
    const db = await openStorage(target);
    dbs.push(db);
    expect(restored).toMatchObject({
      adminConsumerId: f.admin,
      adminConsumerKind: "human",
    });
    expect(
      (
        await db.get<{ live: bigint }>(
          "SELECT count(*) AS live FROM consumer_credentials WHERE revoked_at_ms IS NULL",
        )
      )?.live,
    ).toBe(0n);
    expect(await admissionOpen(db)).toBe(false);
    await expect(
      createMaintenanceService(db, target).resume("before checks"),
    ).rejects.toBeDefined();
    await expect(
      approveRecovery(
        new SQLiteRecoveryStore(db),
        f.admin,
        randomUUID(),
        "too early",
      ),
    ).rejects.toThrow("control");
    await acceptRecoveryControls(
      new SQLiteRecoveryStore(db),
      { oldControllerStopped: true, connections: [], runtimes: [] },
      {
        provider: async () => {
          throw new Error("unexpected simulator provider");
        },
        runtime: async () => {
          throw new Error("unexpected simulator runtime");
        },
      },
    );
    await approveRecovery(
      new SQLiteRecoveryStore(db),
      f.admin,
      randomUUID(),
      "isolated fixture reviewed",
    );
    expect(await admissionOpen(db)).toBe(false);
    await createMaintenanceService(db, target).resume("explicit admin open");
    expect(await admissionOpen(db)).toBe(true);
    await db.check();
    expect(
      await f.db.get(
        "SELECT count(*) n FROM consumer_credentials WHERE revoked_at_ms IS NULL",
      ),
    ).toEqual({ n: 1n });
    await expect(
      restoreBackup({
        backupFile: join(f.dir, "backups", `${view.id}.sqlite`),
        destination: target,
        oldControllerStopped: true,
      }),
    ).rejects.toThrow("empty isolated");
  });
  it("rejects restoring an unknown non-empty ledger and preserves it without creating backups", async () => {
    const dir = await directory();
    const raw = new Database(join(dir, "unknown.sqlite"));
    raw.exec(
      "CREATE TABLE foreign_ledger(id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO foreign_ledger VALUES(1,'preserve-me')",
    );
    raw.pragma("user_version = 12");
    raw.close();
    const destination = await directory();
    await expect(
      restoreBackup({
        backupFile: join(dir, "unknown.sqlite"),
        destination,
        oldControllerStopped: true,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_OPEN_FAILED" });
    expect(
      JSON.parse(
        await readFile(join(destination, "maintenance-state.json"), "utf8"),
      ),
    ).toMatchObject({ state: "restore_open_failed", admission: "closed" });
    const preserved = new Database(join(destination, "hitchlet.sqlite"), {
      readonly: true,
    });
    try {
      expect(
        preserved.prepare("SELECT id, value FROM foreign_ledger").all(),
      ).toEqual([{ id: 1, value: "preserve-me" }]);
      expect(preserved.pragma("user_version", { simple: true })).toBe(12);
    } finally {
      preserved.close();
    }
    const entries = await readdir(destination);
    expect(entries).not.toContain("backups");
  });
  it("rejects restoring a same-version unknown non-empty ledger and preserves it without creating backups", async () => {
    const dir = await directory();
    const raw = new Database(join(dir, "unknown.sqlite"));
    raw.exec(
      "CREATE TABLE foreign_ledger(id INTEGER PRIMARY KEY, value TEXT NOT NULL); INSERT INTO foreign_ledger VALUES(1,'preserve-me')",
    );
    raw.pragma("user_version = 13");
    raw.close();
    const destination = await directory();
    await expect(
      restoreBackup({
        backupFile: join(dir, "unknown.sqlite"),
        destination,
        oldControllerStopped: true,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_OPEN_FAILED" });
    expect(
      JSON.parse(
        await readFile(join(destination, "maintenance-state.json"), "utf8"),
      ),
    ).toMatchObject({ state: "restore_open_failed", admission: "closed" });
    const preserved = new Database(join(destination, "hitchlet.sqlite"), {
      readonly: true,
    });
    try {
      expect(
        preserved.prepare("SELECT id, value FROM foreign_ledger").all(),
      ).toEqual([{ id: 1, value: "preserve-me" }]);
      expect(preserved.pragma("user_version", { simple: true })).toBe(13);
    } finally {
      preserved.close();
    }
    const entries = await readdir(destination);
    expect(entries).not.toContain("backups");
  });
  it("reports schema version 13 from PRAGMA user_version in maintenance diagnostics", async () => {
    const dir = await directory(),
      db = await openStorage(dir);
    dbs.push(db);
    expect(await db.get("PRAGMA user_version")).toEqual({ user_version: 13n });
    expect(
      await db.get(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name='checkout_storage_vm_archive_lineages'",
      ),
    ).toEqual({ name: "checkout_storage_vm_archive_lineages" });
    expect(
      (await createMaintenanceService(db, dir).diagnostics()).schemaVersion,
    ).toBe(13);
  });
  it("signs in the original administrator and revokes the browser session on explicit logout", async () => {
    const f = await fixture();
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logto.configFile,
        LOG_LEVEL: "silent",
      }),
      { storage: f.db },
    );
    apps.push(app);
    expect((await app.inject("/v1/system/health")).statusCode).toBe(401);
    const login = await f.logto.session(app, "administrator");
    const headers = fixtureSessionHeaders(login);
    const health = await app.inject({ url: "/v1/system/health", headers });
    expect(health.statusCode).toBe(200);
    expect(health.headers["cache-control"]).toBe("no-store");
    expect(
      (await app.inject({ url: "/v1/auth/me", headers })).json(),
    ).toMatchObject({ consumerId: f.admin });
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/v1/auth/session",
          headers: { cookie: headers.cookie },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: "DELETE", url: "/v1/auth/session", headers }))
        .statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ url: "/v1/system/health", headers })).statusCode,
    ).toBe(401);
    expect(
      await f.db.get(
        "SELECT count(*) n FROM gui_sessions WHERE revoked_at_ms IS NULL",
      ),
    ).toEqual({ n: 0n });
  });
  it("retains remote withdrawal evidence after the local ticket ages out", async () => {
    const f = await fixture(),
      now = Date.now();
    const t = await f.tickets.acquire(f.consumer, "old-endpoint", f.request);
    await f.tickets.cancel(t.ticketId, f.consumer);
    await f.db.run(
      "UPDATE tickets SET released_at_ms=?,updated_at_ms=? WHERE id=?",
      [now - 181 * 86400000, now - 181 * 86400000, t.ticketId],
    );
    await f.worker.reconcileExpiries();
    await f.db.run(
      "INSERT INTO managed_networks(id,owner_consumer_id,name,lifetime,gateway_id,group_id,created_at_ms,transport) VALUES('project',?,'project','while_in_use','gw','g',?,'endpoint')",
      [f.consumer, now],
    );
    await f.db.run(
      "INSERT INTO managed_network_members(ticket_id,network_id,state,endpoint_json) VALUES(?,'project','attaching','{}')",
      [t.ticketId],
    );
    expect((await pruneHistory(f.db, now)).tickets).toBe(0);
    await f.db.run(
      "UPDATE managed_network_members SET state='detached' WHERE ticket_id=?",
      [t.ticketId],
    );
    expect((await pruneHistory(f.db, now)).tickets).toBe(1);
  });
  it("prunes old terminal graphs while preserving pending/current JSON references and exact event references", async () => {
    const f = await fixture(),
      now = Date.now();
    const ticket = await f.tickets.acquire(
      f.consumer,
      "old-history",
      f.request,
    );
    await f.tickets.cancel(ticket.ticketId, f.consumer);
    await f.db.run(
      "UPDATE tickets SET released_at_ms=?,updated_at_ms=? WHERE id=?",
      [now - 181 * 86400000, now - 181 * 86400000, ticket.ticketId],
    );
    await f.db.run("UPDATE policies SET config_json=?", [
      JSON.stringify({ recoveryTicket: ticket.ticketId }),
    ]);
    expect((await pruneHistory(f.db, now)).tickets).toBe(0);
    await f.db.run("UPDATE policies SET config_json='{}'");
    expect((await pruneHistory(f.db, now)).tickets).toBe(0);
    await f.worker.reconcileExpiries();
    expect((await pruneHistory(f.db, now)).tickets).toBe(1);
    expect(
      await f.db.get("SELECT id FROM tickets WHERE id=?", [ticket.ticketId]),
    ).toBeUndefined();
    await f.db.run(
      "INSERT INTO events(id,aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES(123,'installation','past',1,'past',1,'{}')",
    );
    await f.db.run(
      "UPDATE image_versions SET manifest_json='{\"unrelatedNumber\":12345}'",
    );
    await pruneHistory(f.db, now);
    expect(
      await f.db.get("SELECT id FROM events WHERE id=123"),
    ).toBeUndefined();
  });
  it("bounds a previously issued Logto token by the current Consumer role", async () => {
    const f = await fixture();
    const app = await buildApp(
      loadConfig({
        DATA_DIR: f.dir,
        HITCHLET_LOGTO_FILE: f.logto.configFile,
        LOG_LEVEL: "silent",
      }),
      { storage: f.db },
    );
    apps.push(app);
    const headers = { authorization: `Bearer ${f.consumerToken}` };
    const before = await app.inject({ url: "/v1/auth/me", headers });
    expect(before.json().scopes).toContain("tickets:write");
    await f.db.run(
      "UPDATE consumers SET role='viewer', version=version+1 WHERE id=?",
      [f.consumer],
    );
    const after = await app.inject({ url: "/v1/auth/me", headers });
    expect(after.json()).toMatchObject({
      consumerId: f.consumer,
      role: "viewer",
      scopes: ["tickets:read", "images:read", "events:read"],
    });
  });

  it("replays accepted acquisition during pause and recovers an interrupted backup receipt", async () => {
    const f = await fixture(),
      app = await buildApp(
        loadConfig({
          DATA_DIR: f.dir,
          HITCHLET_LOGTO_FILE: f.logto.configFile,
          LOG_LEVEL: "silent",
        }),
        { storage: f.db },
      );
    apps.push(app);
    const request = {
      method: "POST" as const,
      url: "/v1/tickets",
      headers: {
        authorization: `Bearer ${f.consumerToken}`,
        "idempotency-key": "accepted-before-pause",
      },
      payload: f.request,
    };
    const first = await app.inject(request);
    expect(first.statusCode).toBe(202);
    await createMaintenanceService(f.db, f.dir).pause("operator pause");
    const replay = await app.inject(request);
    expect(replay.statusCode).toBeLessThan(300);
    expect(replay.json().ticket.id).toBe(first.json().ticket.id);
    expect(
      (
        await app.inject({
          ...request,
          headers: {
            ...request.headers,
            "idempotency-key": "new-during-pause",
          },
        })
      ).statusCode,
    ).toBe(503);
    const maintenance = createMaintenanceService(f.db, f.dir),
      backup = await maintenance.backup("replay", f.admin);
    await f.db.run(
      "UPDATE operations SET state='running',result_json=NULL WHERE id=?",
      [backup.id],
    );
    expect(await maintenance.backup("replay", f.admin)).toEqual(backup);
    expect(await maintenance.backups()).toHaveLength(1);
    await f.db.run("UPDATE system_maintenance SET disk_state='low'");
    expect(await maintenance.backup("replay", f.admin)).toEqual(backup);
    await expect(
      maintenance.backup("genuinely-new", f.admin),
    ).rejects.toMatchObject({ code: "STORAGE_MAINTENANCE" });
    await f.db.run(
      "UPDATE operations SET state='running',result_json=NULL WHERE id=?",
      [backup.id],
    );
    expect(await maintenance.backup("replay", f.admin)).toEqual(backup);
  });
  it("latches a real SQLITE_FULL error until a successful probe", async () => {
    const dir = await directory(),
      db = await openStorage(dir);
    dbs.push(db);
    await db.run("CREATE TABLE fill(data BLOB)");
    const pages = await db.get<{ page_count: bigint }>("PRAGMA page_count");
    await db.run(`PRAGMA max_page_count=${pages!.page_count}`);
    await expect(
      db.run("INSERT INTO fill VALUES(zeroblob(1048576))"),
    ).rejects.toMatchObject({ code: "STORAGE_FULL" });
    expect(await admissionOpen(db)).toBe(false);
    await db.run("PRAGMA max_page_count=2147483646");
    await createMaintenanceService(
      db,
      dir,
      { lowWaterMiB: 10, reserveMiB: 1 },
      Date.now,
      async () => ({ bavail: 100, bsize: 1048576 }),
    ).sampleDisk();
    expect(await admissionOpen(db)).toBe(true);
  });
  it("allocates without an image-store sample while still respecting the controller pause", async () => {
    const f = await fixture(),
      node = (await f.db.get<{ id: string }>("SELECT id FROM nodes"))!;
    await f.db.run(
      "UPDATE nodes SET config_json=json_set(config_json,'$.executionMode','docker')",
    );
    const time = Date.now(),
      allocation = randomUUID();
    const insert = {
      kind: "run" as const,
      sql: "INSERT INTO allocations(id,purpose,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,resource_contract_json,ownership_json,created_at_ms,updated_at_ms) SELECT ?,'infrastructure',n.machine_id,n.id,n.runtime_identity_id,a.id,1,'present',?,'{}',?,? FROM nodes n CROSS JOIN image_artifacts a LIMIT 1",
      params: [
        allocation,
        JSON.stringify({ request: f.request.resources }),
        time,
        time,
      ],
    };
    expect(await admissionOpen(f.db, node.id)).toBe(true);
    await f.db.run("UPDATE system_maintenance SET runtime_disks_json=?", [
      JSON.stringify({
        [node.id]: {
          state: "healthy",
          availableMiB: 708,
          reserveMiB: 128,
          observedAtMs: time - 31_000,
        },
      }),
    ]);
    expect(await admissionOpen(f.db, node.id)).toBe(true);
    expect(
      (await createMaintenanceService(f.db, f.dir).health()).runtimeDisks[0],
    ).toMatchObject({ nodeId: node.id, availableMiB: 708 });
    await f.db.run("UPDATE system_maintenance SET paused=1");
    expect(await admissionOpen(f.db, node.id)).toBe(false);
    await expect(f.db.batchTransaction([insert])).rejects.toMatchObject({
      code: "STORAGE_MAINTENANCE",
    });
    await f.db.run("UPDATE system_maintenance SET paused=0");
    await f.db.batchTransaction([insert]);
    expect(await f.db.get("SELECT count(*) n FROM allocations")).toEqual({
      n: 1n,
    });
  });
  it("keeps a restored ready lease and quarantines validation without a lease after authenticated takeover", async () => {
    const f = await fixture(),
      ticket = await f.tickets.acquire(f.consumer, "restore-ready", f.request);
    await f.tickets.reserveNext();
    await f.worker.reconcile();
    const original = await f.db.get<{
      id: string;
      node_id: string;
      image_artifact_id: string;
    }>(
      "SELECT id,node_id,image_artifact_id FROM allocations WHERE ticket_id=?",
      [ticket.ticketId],
    );
    const validation = randomUUID(),
      allocation = randomUUID(),
      time = Date.now();
    await f.db.run(
      "INSERT INTO image_validations(id,image_artifact_id,node_id,requested_by_consumer_id,accepted_contract_json,deadline_ms,created_at_ms,updated_at_ms) VALUES(?,?,?,?,'{}',?,?,?)",
      [
        validation,
        original!.image_artifact_id,
        original!.node_id,
        f.admin,
        time + 600000,
        time,
        time,
      ],
    );
    await f.db.run(
      "INSERT INTO allocations(id,purpose,image_validation_id,machine_id,node_id,runtime_identity_id,image_artifact_id,generation,desired_state,resource_contract_json,ownership_json,created_at_ms,updated_at_ms) SELECT ?,'validation',?,machine_id,node_id,runtime_identity_id,image_artifact_id,1,'present',resource_contract_json,ownership_json,?,? FROM allocations WHERE id=?",
      [allocation, validation, time, time, original!.id],
    );
    await f.db.run(
      "INSERT INTO capacity_claims(id,allocation_id,pool_id,state,cpu_millis,memory_mib,scratch_mib,created_at_ms,updated_at_ms) SELECT ?,?,pool_id,'reserved',1,1,1,?,? FROM capacity_claims LIMIT 1",
      [randomUUID(), allocation, time, time],
    );
    const sourceLease = await f.db.get(
      "SELECT id,expires_at_ms,claimed_at_ms FROM leases WHERE ticket_id=?",
      [ticket.ticketId],
    );
    const view = await createMaintenanceService(f.db, f.dir).backup(),
      target = await directory();
    await restoreBackup({
      backupFile: join(f.dir, "backups", `${view.id}.sqlite`),
      destination: target,
      oldControllerStopped: true,
    });
    const db = await openStorage(target);
    dbs.push(db);
    // Inject authenticated takeover evidence; the external Docker verifier is
    // independently exercised by the main review on the real isolated Engine.
    const profile = {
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
    const state = JSON.parse(
      (await db.get<{ recovery_json: string }>(
        "SELECT recovery_json FROM system_maintenance",
      ))!.recovery_json,
    );
    state.oldRuntimeProfiles = [
      {
        nodeId: original!.node_id,
        runtimeIdentityId: (await db.get<{ runtime_identity_id: string }>(
          "SELECT runtime_identity_id FROM nodes",
        ))!.runtime_identity_id,
        runtimeProfile: profile,
      },
    ];
    state.oldConnectionRevisions = [];
    // reconciling means all old credentials were rejected and inventory read.
    state.stage = "reconciling";
    const readAtMs: number = Date.now() - 1_000;
    state.restoredAtMs = readAtMs - 60_000;
    const recoverySnapshot: string = JSON.stringify(state);
    await db.run("UPDATE system_maintenance SET recovery_json=?", [
      recoverySnapshot,
    ]);
    await db.run("UPDATE allocations SET observed_state='running' WHERE id=?", [
      original!.id,
    ]);
    const stalledApproval: string = randomUUID();
    await db.run(
      "UPDATE operations SET result_json=json_set(result_json,'$.integrity',json(?)),controller_epoch=(SELECT controller_epoch FROM installations) WHERE allocation_id=? AND kind='allocation.provision'",
      [
        JSON.stringify({ state: "healthy", observedAtMs: readAtMs - 60_000 }),
        original!.id,
      ],
    );
    // The report is still valid at the planning clock and stale at the writer.
    await expect(
      approveRecovery(
        new SQLiteRecoveryStore(db),
        f.admin,
        stalledApproval,
        "read before writer was available",
        () => readAtMs,
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
    expect(
      await db.get("SELECT recovery_json FROM system_maintenance"),
    ).toEqual({
      recovery_json: recoverySnapshot,
    });
    expect(
      await db.get("SELECT id FROM audit_entries WHERE request_id=?", [
        stalledApproval,
      ]),
    ).toBeUndefined();
    await db.run(
      "UPDATE operations SET result_json=json_set(result_json,'$.integrity',json(?)),controller_epoch=(SELECT controller_epoch FROM installations) WHERE allocation_id=? AND kind='allocation.provision'",
      [
        JSON.stringify({ state: "healthy", observedAtMs: Date.now() }),
        original!.id,
      ],
    );
    await approveRecovery(
      new SQLiteRecoveryStore(db),
      f.admin,
      randomUUID(),
      "fresh authenticated inventory and integrity reviewed",
    );
    expect(
      await db.get(
        "SELECT id,expires_at_ms,claimed_at_ms FROM leases WHERE ticket_id=?",
        [ticket.ticketId],
      ),
    ).toEqual(sourceLease);
    expect(
      await db.get("SELECT state FROM capacity_claims WHERE allocation_id=?", [
        allocation,
      ]),
    ).toEqual({ state: "quarantined" });
    expect(
      await db.get("SELECT admission FROM nodes WHERE id=?", [
        original!.node_id,
      ]),
    ).toEqual({ admission: "disabled" });
    expect(await admissionOpen(db)).toBe(false);
  });
  it("prunes an old graph despite an unrelated concurrent event, but preserves a newly present owned resource", async () => {
    const f = await fixture(),
      time = Date.now();
    const ticket = await f.tickets.acquire(
      f.consumer,
      "retention-race",
      f.request,
    );
    await f.tickets.reserveNext();
    await f.worker.reconcile();
    await f.tickets.cancel(ticket.ticketId, f.consumer);
    await f.worker.reconcile();
    const age = 181 * 86400000;
    await f.db.run(
      "UPDATE tickets SET released_at_ms=?,updated_at_ms=? WHERE id=?",
      [time - age, time - age, ticket.ticketId],
    );
    expect((await pruneHistory(f.db, time)).tickets).toBe(0);
    expect(
      await f.db.get(
        "SELECT id FROM operations WHERE allocation_id IN(SELECT id FROM allocations WHERE ticket_id=?) AND kind='allocation.cleanup'",
        [ticket.ticketId],
      ),
    ).toBeDefined();
    await f.worker.reconcileExpiries();
    const resource = (await f.db.get<{ id: string }>(
      "SELECT m.id FROM managed_resources m JOIN allocations a ON a.id=m.allocation_id WHERE a.ticket_id=? AND m.ownership='owned' LIMIT 1",
      [ticket.ticketId],
    ))!;
    const batch = f.db.batchTransaction.bind(f.db);
    let race = true;
    vi.spyOn(f.db, "batchTransaction").mockImplementation(
      async (statements) => {
        if (
          race &&
          statements.some((s) => s.sql.startsWith("DELETE FROM tickets"))
        ) {
          race = false;
          await f.db.run(
            "UPDATE managed_resources SET observed_state='present' WHERE id=?",
            [resource.id],
          );
        }
        return batch(statements);
      },
    );
    expect((await pruneHistory(f.db, time)).tickets).toBe(0);
    expect(
      await f.db.get("SELECT id FROM tickets WHERE id=?", [ticket.ticketId]),
    ).toBeDefined();
    await f.db.run(
      "UPDATE managed_resources SET observed_state='absent' WHERE id=?",
      [resource.id],
    );
    vi.spyOn(f.db, "batchTransaction").mockImplementation(
      async (statements) => {
        if (statements.some((s) => s.sql.startsWith("DELETE FROM tickets")))
          await f.db.run(
            "INSERT INTO events(aggregate_type,aggregate_id,aggregate_version,event_type,occurred_at_ms,payload_json) VALUES('installation','unrelated',1,'unrelated',?,'{}')",
            [time],
          );
        return batch(statements);
      },
    );
    expect((await pruneHistory(f.db, time)).tickets).toBe(1);
  });
  it("continues healthy daily backups during an administrator pause", async () => {
    const f = await fixture(),
      maintenance = createMaintenanceService(
        f.db,
        f.dir,
        { lowWaterMiB: 10, reserveMiB: 1 },
        Date.now,
        async () => ({ bavail: 100, bsize: 1048576 }),
      );
    await maintenance.pause("new admission paused");
    await maintenance.maintain();
    expect(await maintenance.backups()).toHaveLength(1);
    expect(await admissionOpen(f.db)).toBe(false);
  });
  it("treats a reappearing completed allocation as unknown inventory", async () => {
    const f = await fixture(),
      ticket = await f.tickets.acquire(f.consumer, "reappeared", f.request);
    await f.tickets.reserveNext();
    await f.worker.reconcile();
    const row = (await f.db.get<{
      id: string;
      node_id: string;
      generation: bigint;
      contract_hash: string;
      operation_id: string;
    }>(
      "SELECT a.id,a.node_id,a.generation,c.contract_hash,o.id operation_id FROM allocations a JOIN resolved_provision_contracts c ON c.id=a.resolved_provision_contract_id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE a.ticket_id=?",
      [ticket.ticketId],
    ))!;
    await f.tickets.cancel(ticket.ticketId, f.consumer);
    await f.worker.reconcile();
    const profile = {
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
    let calls = 0;
    const verifier = recoveryControlVerifier(
      new RecoveryBindings(f.db),
      { get: async () => "unused" },
      new DockerSshConnections(
        new SQLiteProviderConnectionStore(f.db),
        new RecoveryBindings(f.db),
        { get: async () => "unused" },
      ),
      () => ({
        storageFacts: async (request) => {
          if (calls++ === 0) throw new Error("Runtime Agent returned HTTP 401");
          return {
            ...request,
            observedAtMs: Date.now(),
            receivedAtMs: Date.now(),
            controllerEpoch: 55,
            imageStore: { root: "/fixture", availableMiB: 10000 },
            mounts: [],
            inventory: [
              {
                kind: "container",
                id: "reappeared",
                allocationId: row.id,
                generation: String(row.generation),
                contractHash: row.contract_hash,
                operationId: row.operation_id,
              },
            ],
          };
        },
      }),
    );
    expect(await verifier.runtime(profile, profile, row.node_id)).toEqual({
      controllerEpoch: 55,
      unknownResources: 1,
    });
  });
  it("verifies every historical logical connection credential and the unique Node Agent once", async () => {
    const f = await fixture(),
      node = (await f.db.get<{
        id: string;
        runtime_identity_id: string;
        provider_connection_id: string;
      }>("SELECT id,runtime_identity_id,provider_connection_id FROM nodes"))!;
    await expect(
      f.db.run(
        "INSERT INTO nodes(id,machine_id,name,backend_kind,provider_connection_id,runtime_identity_id,pool_id,created_at_ms,updated_at_ms) SELECT ?,machine_id,'duplicate','docker',provider_connection_id,runtime_identity_id,pool_id,created_at_ms,updated_at_ms FROM nodes WHERE id=?",
        [randomUUID(), node.id],
      ),
    ).rejects.toMatchObject({ code: "STORAGE_CONSTRAINT" });
    const profile = {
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
    const oldConnections: {
        connectionId: string;
        runtimeIdentityId: string;
        revisionId: string;
        secretVersionRef: string | null;
      }[] = [],
      connections: { connectionId: string; revisionId: string }[] = [];
    const old = (await f.db.get<{ id: string }>(
      "SELECT id FROM provider_connection_revisions WHERE connection_id=?",
      [node.provider_connection_id],
    ))!.id;
    oldConnections.push({
      connectionId: node.provider_connection_id,
      runtimeIdentityId: node.runtime_identity_id,
      revisionId: old,
      secretVersionRef: null,
    });
    for (const [connectionId, start] of [
      [node.provider_connection_id, 2],
      [randomUUID(), 1],
    ] as const) {
      if (start === 1)
        await f.db.run(
          "INSERT INTO provider_connections(id,backend_kind,runtime_identity_id,created_at_ms,updated_at_ms) VALUES(?,'docker',?,?,?)",
          [connectionId, node.runtime_identity_id, Date.now(), Date.now()],
        );
      for (let revision = start; revision <= start + 1; revision++) {
        const id = randomUUID();
        const ref = `secret:${(revision === start ? "e" : "f").repeat(32)}`;
        await f.db.run(
          "INSERT INTO provider_connection_revisions(id,connection_id,revision,endpoint_ref,provider_endpoint_id,secret_version_ref,verified_runtime_identity_id,verified_at_ms,evidence_json,created_at_ms) VALUES(?,?,?,'https://portainer.test','1',?,?,?,'{}',?)",
          [
            id,
            connectionId,
            revision,
            ref,
            node.runtime_identity_id,
            Date.now(),
            Date.now(),
          ],
        );
        if (revision === start)
          oldConnections.push({
            connectionId,
            runtimeIdentityId: node.runtime_identity_id,
            revisionId: id,
            secretVersionRef: ref,
          });
        else {
          connections.push({ connectionId, revisionId: id });
          await f.db.run(
            "UPDATE provider_connections SET current_revision_id=? WHERE id=?",
            [id, connectionId],
          );
        }
      }
    }
    await f.db.run("UPDATE system_maintenance SET paused=1,recovery_json=?", [
      JSON.stringify({
        id: randomUUID(),
        restoredAtMs: Date.now(),
        stage: "controls_required",
        oldConnectionRevisions: oldConnections,
        oldRuntimeProfiles: [
          {
            nodeId: node.id,
            runtimeIdentityId: node.runtime_identity_id,
            runtimeProfile: profile,
          },
        ],
        restoredAllocationIds: [],
        quarantinedNodes: [],
      }),
    ]);
    const provider = vi.fn(async () => {}),
      runtime = vi.fn(async () => ({
        controllerEpoch: 57,
        unknownResources: 0,
      }));
    await acceptRecoveryControls(
      new SQLiteRecoveryStore(f.db),
      {
        oldControllerStopped: true,
        connections,
        runtimes: [
          {
            nodeId: node.id,
            runtimeProfile: {
              ...profile,
              runtimeAgent: {
                ...profile.runtimeAgent,
                tokenSecretRef: `secret:${"0".repeat(32)}`,
              },
            },
          },
        ],
      },
      { provider, runtime },
    );
    expect(provider.mock.calls).toHaveLength(3);
    expect(runtime).toHaveBeenCalledOnce();
    expect(
      await f.db.get("SELECT controller_epoch FROM installations"),
    ).toEqual({ controller_epoch: 58n });
    expect(await admissionOpen(f.db)).toBe(false);
  });
  it("executes exact cache eviction ledger steps while local disk is low", async () => {
    const f = await fixture();
    await f.db.run(
      "INSERT INTO image_caches(node_id,image_artifact_id,desired_state,observed_state,local_ref,digest_verified_at_ms) SELECT n.id,a.id,'present','ready',a.content_digest,? FROM nodes n CROSS JOIN image_artifacts a LIMIT 1",
      [Date.now()],
    );
    const cache = (await f.db.get<{
      node_id: string;
      image_artifact_id: string;
    }>("SELECT node_id,image_artifact_id FROM image_caches LIMIT 1"))!;
    const plan = await new SQLiteImageValidationStore(f.db).planCacheEviction({
      nodeId: cache.node_id,
      artifactId: cache.image_artifact_id,
    });
    expect(plan.state).toBe("queued");
    await f.db.run("UPDATE system_maintenance SET disk_state='low'");
    const store = new SQLiteImageCacheStore(f.db),
      op = (await store.claimDue())[0]!;
    expect(op.kind).toBe("image-cache.evict");
    expect(await store.evictionBlock(op)).toBeUndefined();
    expect(await store.markDeleteStarted(op, "exact-image")).toBe(true);
    expect(await store.markDeleteConfirmed(op)).toBe(true);
    expect(await store.recordAbsent(op)).toBe(true);
    expect(
      await f.db.get(
        "SELECT observed_state FROM image_caches WHERE node_id=? AND image_artifact_id=?",
        [cache.node_id, cache.image_artifact_id],
      ),
    ).toEqual({ observed_state: "missing" });
  });
  it("requires a new delete acknowledgement after a confirmed image is found present again", async () => {
    const f = await fixture();
    let now = Date.now();
    await f.db.run(
      "INSERT INTO image_caches(node_id,image_artifact_id,desired_state,observed_state,local_ref,digest_verified_at_ms) SELECT n.id,a.id,'present','ready',a.content_digest,? FROM nodes n CROSS JOIN image_artifacts a LIMIT 1",
      [now],
    );
    const cache = (await f.db.get<{
      node_id: string;
      image_artifact_id: string;
    }>("SELECT node_id,image_artifact_id FROM image_caches LIMIT 1"))!;
    const planned = await new SQLiteImageValidationStore(
      f.db,
    ).planCacheEviction({
      nodeId: cache.node_id,
      artifactId: cache.image_artifact_id,
    });
    expect(planned.state).toBe("queued");
    now = Date.now();
    const store = new SQLiteImageCacheStore(f.db, () => now);
    const [first] = await store.claimDue(1, true);
    expect(await store.markDeleteStarted(first!, "exact-image")).toBe(true);
    expect(await store.markDeleteConfirmed(first!)).toBe(true);
    await store.finish(
      first!.operationId,
      first!.ownerToken,
      "unknown",
      "provider_error",
    );
    const retry = await store.operationReceipt(
      cache.node_id,
      first!.operationId,
    );
    now = retry!.nextCheckAtMs + 1;
    const [second] = await store.claimDue(1, true);
    expect(second).toMatchObject({
      operationId: first!.operationId,
      deleteConfirmed: true,
    });
    await f.db
      .run(`CREATE TRIGGER reject_fixture_delete_marker BEFORE UPDATE OF result_json ON operations
      WHEN NEW.id=OLD.id AND json_extract(NEW.result_json,'$.deleteConfirmed')=0
      BEGIN SELECT RAISE(IGNORE); END`);
    await expect(
      store.markDeleteStarted(second!, "exact-image"),
    ).rejects.toMatchObject({
      code: "STORAGE_CAS_FAILED",
    });
    await f.db.run("DROP TRIGGER reject_fixture_delete_marker");
    expect(await store.markDeleteStarted(second!, "exact-image")).toBe(true);
    expect(await store.markDeleteConfirmed(first!)).toBe(false);
    expect(await store.recordAbsent(second!)).toBe(false);
    expect(
      await store.operationReceipt(cache.node_id, second!.operationId),
    ).toMatchObject({
      state: "running",
      cache: { observedState: "evicting" },
    });
    await f.db
      .run(`CREATE TRIGGER reject_fixture_delete_confirmation BEFORE UPDATE OF result_json ON operations
      WHEN NEW.id=OLD.id AND json_extract(NEW.result_json,'$.deleteConfirmed')=1
      BEGIN SELECT RAISE(IGNORE); END`);
    await expect(store.markDeleteConfirmed(second!)).rejects.toMatchObject({
      code: "STORAGE_CAS_FAILED",
    });
    expect(await store.recordAbsent(second!)).toBe(false);
    await f.db.run("DROP TRIGGER reject_fixture_delete_confirmation");
    expect(await store.markDeleteConfirmed(second!)).toBe(true);
    expect(await store.recordAbsent(second!)).toBe(true);
  });

  it("bounds log files, including oversized records", async () => {
    const dir = await directory(),
      stream = new RotatingLog(dir, 1024, 2);
    for (let i = 0; i < 8; i++)
      await new Promise<void>((resolve, reject) =>
        stream.write(Buffer.from("x".repeat(600) + "\n"), (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    await new Promise<void>((resolve, reject) =>
      stream.write(Buffer.from("secret-sized".repeat(200)), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    stream.end();
    expect((await readdir(dir)).length).toBeLessThanOrEqual(3);
    expect(await readFile(join(dir, "controller.log"), "utf8")).toContain(
      "omitted",
    );
  });
});

it("credential intent pins terminal history until reference destruction is durable", async () => {
  const f = await fixture(),
    now = Date.now();
  const ticket = await f.tickets.acquire(
    f.consumer,
    "credential-history",
    f.request,
  );
  await f.tickets.cancel(ticket.ticketId, f.consumer);
  await f.worker.reconcileExpiries();
  await f.db.run(
    "UPDATE tickets SET released_at_ms=?,updated_at_ms=? WHERE id=?",
    [now - 181 * 86400000, now - 181 * 86400000, ticket.ticketId],
  );
  await f.db.run(
    "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,ticket_id,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,?,?,?,?,?,?,?)",
    [
      f.consumer,
      "tickets.console.credentials.intent",
      ticket.ticketId + ":1",
      "a".repeat(64),
      ticket.ticketId,
      JSON.stringify({
        state: "destroying",
        secretRef: "secret:" + "a".repeat(32),
      }),
      now - 181 * 86400000,
      now - 86400000,
    ],
  );
  expect((await pruneHistory(f.db, now)).tickets).toBe(0);
  await f.db.run(
    "UPDATE idempotency_keys SET safe_response_json=? WHERE route_scope='tickets.console.credentials.intent'",
    [JSON.stringify({ state: "destroyed", secretRef: null })],
  );
  expect((await pruneHistory(f.db, now)).tickets).toBe(1);
});
it("credential API authenticates and binds generation/key, validates input and never caches material", async () => {
  const f = await fixture(),
    seen: any[] = [];
  const result = {
    ticketId: "fixture",
    generation: 1,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    status: "unknown",
  };
  const app = await buildApp(
    loadConfig({
      DATA_DIR: f.dir,
      HITCHLET_LOGTO_FILE: f.logto.configFile,
      LOG_LEVEL: "silent",
    }),
    {
      storage: f.db,
      consoleCredentials: {
        prepare: async (...args: any[]) => {
          seen.push(args);
          return result;
        },
        read: async (...args: any[]) => {
          seen.push(args);
          return result;
        },
      } as any,
    },
  );
  apps.push(app);
  const headers = { authorization: `Bearer ${f.token}` };
  const unauthorized = await app.inject({
    method: "POST",
    url: "/v1/tickets/fixture/console-credentials",
    payload: { generation: 1 },
  });
  expect(unauthorized.statusCode).toBe(401);
  expect(seen).toEqual([]);
  const missingKey = await app.inject({
    method: "POST",
    url: "/v1/tickets/fixture/console-credentials",
    headers,
    payload: { generation: 1 },
  });
  expect(missingKey.statusCode).toBe(422);
  const prepared = await app.inject({
    method: "POST",
    url: "/v1/tickets/fixture/console-credentials",
    headers: { ...headers, "idempotency-key": "saved-key" },
    payload: { generation: 1 },
  });
  expect(prepared.statusCode).toBe(200);
  expect(prepared.headers["cache-control"]).toBe("no-store");
  expect(seen[0]).toEqual([f.serviceAdminId, "fixture", 1, "saved-key"]);
  const read = await app.inject({
    url: "/v1/tickets/fixture/console-credentials?generation=1",
    headers,
  });
  expect(read.statusCode).toBe(200);
  expect(read.headers.pragma).toBe("no-cache");
  expect(seen[1]).toEqual([f.serviceAdminId, "fixture", 1]);
  const bad = await app.inject({
    url: "/v1/tickets/fixture/console-credentials?generation=0",
    headers,
  });
  expect(bad.statusCode).toBe(422);
  expect(seen).toHaveLength(2);
  const document = (await app.inject({ url: "/v1/openapi.json" })).json();
  expect(
    document.paths["/v1/tickets/{ticketId}/console-credentials"],
  ).toHaveProperty("get");
});

it("credential reservation uses the current ledger constraints and stable generation slot", async () => {
  const { ConsoleCredentialStore } = await import("@hitchlet/sqlite/access");
  const f = await fixture(),
    now = Date.now();
  const receipt = await f.tickets.acquire(
    f.consumer,
    "credential-reserve",
    f.request,
  );
  await f.tickets.reserveNext();
  await f.worker.reconcile();
  const lease = (await f.db.get<{ allocation_id: string; generation: bigint }>(
    "SELECT allocation_id,generation FROM leases WHERE ticket_id=?",
    [receipt.ticketId],
  ))!;
  await f.db.run("UPDATE leases SET claimed_at_ms=? WHERE ticket_id=?", [
    now,
    receipt.ticketId,
  ]);
  const store = new ConsoleCredentialStore(f.db);
  const intent = {
    version: 1 as const,
    allocationId: lease.allocation_id,
    generation: Number(lease.generation),
    nonce: randomUUID(),
    secretRef: "secret:" + "b".repeat(32),
    state: "reserved" as const,
  };
  expect(
    await store.reserve(f.consumer, receipt.ticketId, intent, now),
  ).toEqual(intent);
  expect(
    await store.reserve(
      f.consumer,
      receipt.ticketId,
      { ...intent, nonce: randomUUID(), secretRef: "secret:" + "c".repeat(32) },
      now,
    ),
  ).toEqual(intent);
  const prepared = await store.update(f.consumer, receipt.ticketId, intent, {
    ...intent,
    state: "prepared",
  });
  expect(prepared.state).toBe("prepared");
  expect(
    await store.cleanupEvidence(f.consumer, receipt.ticketId, prepared),
  ).toEqual({
    ticketReleased: false,
    ticketCleanupComplete: false,
    allocationCleanupComplete: false,
    allocationDesiredAbsent: false,
    allocationObservedAbsent: false,
    ownedResourcesAbsent: false,
    capacityClaimsReleased: false,
  });
  const row = (await f.db.get<{ request_hash: string }>(
    "SELECT request_hash FROM idempotency_keys WHERE route_scope='tickets.console.credentials.intent'",
  ))!;
  expect(row.request_hash).toMatch(/^[a-f0-9]{64}$/);
});
