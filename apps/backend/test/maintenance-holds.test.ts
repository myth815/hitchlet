import { fixtureSeedLogto } from "./fixtures/logto.js";
import { afterEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { HitchletClient } from "@hitchlet/sdk";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { MaintenanceHoldService } from "@hitchlet/maintenance";
import { SQLiteMaintenanceHoldStore } from "@hitchlet/sqlite/maintenance";
import { loadMachineAdmission } from "@hitchlet/sqlite/tickets";
import { evaluateMachineAdmission } from "@hitchlet/capacity";
import { SQLiteEnergyStore } from "@hitchlet/sqlite/maintenance";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-maintenance-holds-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [resolve("dist/cli/init-simulator.js")],
    { env: { ...process.env, DATA_DIR: dir } },
  );
  const db = await openStorage(dir);
  cleanup.push(() => db.close());
  const users = await fixtureSeedLogto(db, dir, {
    adminId: stdout.match(/Initial admin ID: (\S+)/)![1]!,
    consumerId: stdout.match(/Consumer ID: (\S+)/)![1]!,
  });
  const { adminToken, consumerToken: holderToken } = users;
  const machine = await db.get<{ id: string }>(
    "SELECT id FROM machines LIMIT 1",
  );
  const node = await db.get<{ id: string }>(
    "SELECT id FROM nodes WHERE machine_id=? LIMIT 1",
    [machine!.id],
  );
  const holder = await db.get<{ id: string; authorization_json: string }>(
    "SELECT id,authorization_json FROM consumers WHERE role='consumer' LIMIT 1",
  );
  const authorization = JSON.parse(holder!.authorization_json) as Record<
    string,
    unknown
  >;
  authorization.nodeIds = [node!.id];
  await db.run("UPDATE consumers SET authorization_json=? WHERE id=?", [
    JSON.stringify(authorization),
    holder!.id,
  ]);
  await db.run(
    "UPDATE machines SET admission='enabled',observed_power='on',power_lifecycle='idle' WHERE id=?",
    [machine!.id],
  );
  const app = await buildApp(
    loadConfig({
      DATA_DIR: dir,
      HITCHLET_LOGTO_FILE: users.logto.configFile,
      GUI_DIR: "/no-gui",
      LOG_LEVEL: "silent",
    }),
    { storage: db },
  );
  cleanup.push(() => app.close());
  const client = (token: string) =>
    new HitchletClient("https://controller.test", {
      auth: { kind: "bearer", token },
      fetch: async (input, init) => {
        const response = await app.inject({
          url: new URL(String(input)).pathname,
          method: init?.method as "GET" | "PUT" | "POST",
          headers: Object.fromEntries(new Headers(init?.headers)),
          ...(init?.body ? { payload: String(init.body) } : {}),
        });
        return new Response(response.body, {
          status: response.statusCode,
          headers: { "content-type": "application/json" },
        });
      },
    });
  return {
    app,
    db,
    machineId: machine!.id,
    nodeId: node!.id,
    holderId: holder!.id,
    holderToken,
    holder: client(holderToken),
    other: client(adminToken),
  };
}

describe("collaborator maintenance Holds", () => {
  it("is owner-bound and idempotent, protects power without adding an admission veto, and remains explicitly releasable", async () => {
    const f = await fixture(),
      holdId = randomUUID(),
      key = randomUUID();
    const first = await f.holder.admin.acquireMaintenanceHold(
      f.machineId,
      holdId,
      { reason: "Collaborator maintenance" },
      key,
    );
    const replay = await f.holder.admin.acquireMaintenanceHold(
      f.machineId,
      holdId,
      { reason: "Collaborator maintenance" },
      key,
    );
    const reasserted = await f.holder.admin.acquireMaintenanceHold(
      f.machineId,
      holdId,
      { reason: "Collaborator maintenance" },
      randomUUID(),
    );
    expect(first).toEqual(replay);
    expect(first).toEqual(reasserted);
    expect(first).toMatchObject({
      id: holdId,
      machineId: f.machineId,
      createdByConsumerId: f.holderId,
      reason: "Collaborator maintenance",
      expiresAtMs: null,
      releasedAtMs: null,
      state: "active",
    });
    expect(await f.holder.admin.maintenanceHolds(f.machineId)).toEqual([first]);
    await expect(
      f.other.admin.maintenanceHold(f.machineId, holdId),
    ).rejects.toThrow();
    await expect(
      f.other.admin.releaseMaintenanceHold(f.machineId, holdId, randomUUID()),
    ).rejects.toThrow();
    await expect(
      f.holder.admin.acquireMaintenanceHold(
        f.machineId,
        holdId,
        { reason: "Different reason" },
        randomUUID(),
      ),
    ).rejects.toThrow();

    const forgedOwner = await f.app.inject({
      url: `/v1/machines/${f.machineId}/maintenance-holds/${randomUUID()}`,
      method: "PUT",
      headers: {
        authorization: `Bearer ${f.holderToken}`,
        "idempotency-key": randomUUID(),
      },
      payload: { reason: "forged", createdByConsumerId: f.holderId },
    });
    expect(forgedOwner.statusCode).toBe(422);
    const ignoredReleaseBody = await f.app.inject({
      url: `/v1/machines/${f.machineId}/maintenance-holds/${holdId}/release`,
      method: "POST",
      headers: { authorization: `Bearer ${f.holderToken}` },
      payload: { unexpected: true },
    });
    expect(ignoredReleaseBody.statusCode).toBe(422);
    expect(await f.holder.admin.maintenanceHold(f.machineId, holdId)).toEqual(
      first,
    );

    const snapshot = await loadMachineAdmission(f.db, f.machineId, Date.now()),
      admission = evaluateMachineAdmission(
        snapshot.context,
        Date.now(),
        f.nodeId,
      ),
      withoutNewHold = evaluateMachineAdmission(
        {
          ...snapshot.context,
          holds: snapshot.context.holds.filter((hold) => hold.id !== holdId),
        },
        Date.now(),
        f.nodeId,
      ),
      power = await new SQLiteEnergyStore(f.db).read(f.machineId, Date.now());
    expect(admission.reasonCodes).not.toContain("machine_hold");
    expect(admission.reasonCodes).toEqual(withoutNewHold.reasonCodes);
    expect(power.hold).toBe(1);
    const grant = await f.db.get<{ authorization_json: string }>(
      "SELECT authorization_json FROM consumers WHERE id=?",
      [f.holderId],
    );
    const revoked = JSON.parse(grant!.authorization_json) as Record<
      string,
      unknown
    >;
    revoked.nodeIds = [];
    await f.db.run("UPDATE consumers SET authorization_json=? WHERE id=?", [
      JSON.stringify(revoked),
      f.holderId,
    ]);
    await expect(
      f.holder.admin.acquireMaintenanceHold(
        f.machineId,
        randomUUID(),
        { reason: "No current machine grant" },
        randomUUID(),
      ),
    ).rejects.toThrow();
    const releaseKey = randomUUID(),
      released = await f.holder.admin.releaseMaintenanceHold(
        f.machineId,
        holdId,
        releaseKey,
      ),
      repeated = await f.holder.admin.releaseMaintenanceHold(
        f.machineId,
        holdId,
        randomUUID(),
      );
    expect(released).toMatchObject({ state: "released", id: holdId });
    expect(repeated).toEqual(released);
    expect(await f.holder.admin.maintenanceHold(f.machineId, holdId)).toEqual(
      released,
    );
    await expect(
      f.holder.admin.acquireMaintenanceHold(
        f.machineId,
        holdId,
        { reason: "Collaborator maintenance" },
        randomUUID(),
      ),
    ).rejects.toThrow();
  });

  it("refuses acquisition after power commit may have been issued", async () => {
    const f = await fixture(),
      now = Date.now();
    const service = new MaintenanceHoldService(
      new SQLiteMaintenanceHoldStore(f.db),
      () => now,
    );
    const energy = new SQLiteEnergyStore(f.db);
    const id = await energy.begin(
      await energy.read(f.machineId, now),
      "shutdown",
      "manual",
    );
    const op = await energy.operation(id, now);
    expect(
      await energy.dispatch(await energy.read(f.machineId, now), op!),
    ).toBe(true);
    await expect(
      service.acquire({
        machineId: f.machineId,
        holdId: randomUUID(),
        body: { reason: "In-flight maintenance" },
        actor: { consumerId: f.holderId, scopes: ["tickets:write"] },
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(
      Number(
        (
          await f.db.get<{ count: bigint }>(
            "SELECT count(*) AS count FROM holds WHERE machine_id=? AND kind='manual' AND substr(reason,1,?)='[collaborator-maintenance:'",
            [f.machineId, "[collaborator-maintenance:".length],
          )
        )?.count,
      ),
    ).toBe(0);
  });

  it("resets an unobserved idle timer in the same release transaction", async () => {
    const f = await fixture(),
      now = Date.now(),
      holdId = randomUUID();
    await f.db.run("UPDATE machines SET energy_idle_since_ms=? WHERE id=?", [
      now - 10000,
      f.machineId,
    ]);
    const service = new MaintenanceHoldService(
        new SQLiteMaintenanceHoldStore(f.db),
        () => now,
      ),
      actor = { consumerId: f.holderId, scopes: ["tickets:write"] };
    await service.acquire({
      machineId: f.machineId,
      holdId,
      body: { reason: "Short collaborator task" },
      actor,
      requestId: randomUUID(),
    });
    const receipts = await Promise.all(
      [randomUUID(), randomUUID()].map((requestId) =>
        service.release({
          machineId: f.machineId,
          holdId,
          actor,
          requestId,
        }),
      ),
    );
    expect(receipts[0]).toEqual(receipts[1]);
    expect(receipts[0]?.state).toBe("released");
    expect(
      (
        await f.db.get("SELECT energy_idle_since_ms FROM machines WHERE id=?", [
          f.machineId,
        ])
      )?.energy_idle_since_ms,
    ).toBeNull();
  });
});
