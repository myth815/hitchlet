import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteHostEnrollmentStore,
  SQLiteMachineNodeStore,
} from "@hitchlet/sqlite/inventory";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { createOperationWorker } from "../src/bootstrap/providers/operation-worker.js";
import { createTicketService } from "../src/bootstrap/tickets/tickets.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-device-admission-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db: Storage = await openStorage(directory);
  cleanups.push(() => db.close());
  const users = await initializeSimulatorLedger(db);
  const machine = (await db.get<{ id: string }>("SELECT id FROM machines"))!.id;
  const now = Date.now();
  const installation = (await db.get<{ installation_id: string }>(
    "SELECT installation_id FROM installations",
  ))!;
  return {
    get db() {
      return db;
    },
    machine,
    now,
    users,
    simulator() {
      return createOperationWorker({
        storage: db,
        installationId: installation.installation_id,
        execution: new PersistentSimulator(join(directory, "external")),
      });
    },
    tickets() {
      return createTicketService({
        storage: db,
        installationId: installation.installation_id,
        now: () => now,
      });
    },
  };
}
const zero = { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 };

it("applies saved budgets, leaves Profile independent and binds a device back to the original Machine", async () => {
  const f = await fixture();
  const tickets = f.tickets();
  const ticket = await tickets.acquire(f.users.consumerId, randomUUID(), {
    image: { versionId: f.users.imageVersionId },
    resources: { ...zero, cpuMillis: 500, memoryMiB: 512 },
    networkProfileId: f.users.networkProfileId,
    lease: { requestedSeconds: 900, maximumLifetimeSeconds: 1800 },
  });
  await tickets.reserveNext();
  const frozen = () =>
    f.db.get(
      `SELECT l.id leaseId, l.version leaseVersion, a.id allocationId,
    c.id claimId, c.state claimState, o.connection_revision_id connectionRevisionId
    FROM allocations a JOIN leases l ON l.allocation_id=a.id
    JOIN capacity_claims c ON c.allocation_id=a.id
    JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision'
    WHERE a.ticket_id=?`,
      [ticket.ticketId],
    );
  const expected = await frozen();
  expect(expected).toMatchObject({ claimState: "reserved" });
  const maximum = { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 4096 };
  const attended = { ...maximum, cpuMillis: 1000 };
  await f.db.run(
    "UPDATE machines SET management_json=?,usage_mode='shared' WHERE id=?",
    [
      JSON.stringify({
        budget: { maximum, attendedMaximum: attended, blockWhileInUse: true },
        deviceBindingRequired: true,
      }),
      f.machine,
    ],
  );
  await f.db.run(
    "UPDATE nodes SET config_json=json_set(config_json,'$.rootCapacityLimit',json(?)) WHERE machine_id=?",
    [JSON.stringify(attended), f.machine],
  );
  const inventory = new SQLiteMachineNodeStore(f.db);
  const [initial] = await inventory.listMachineDependencies();
  expect(initial).toMatchObject({
    machineId: f.machine,
    budget: { maximum, attendedMaximum: attended, blockWhileInUse: true },
    deviceBindingRequired: true,
    canAdmitTenants: false,
  });
  expect(await frozen()).toEqual(expected);
  await f.simulator().reconcileBeforeScheduling();
  const ready = await frozen();
  const delivered = await f.db.get(
    "SELECT t.phase,o.state,o.result_json FROM tickets t JOIN allocations a ON a.ticket_id=t.id JOIN operations o ON o.allocation_id=a.id AND o.kind='allocation.provision' WHERE t.id=?",
    [ticket.ticketId],
  );
  expect(delivered, JSON.stringify(delivered)).toMatchObject({
    phase: "ready",
    state: "succeeded",
  });
  const enrollments = new SQLiteHostEnrollmentStore(f.db);
  const enrolled = await enrollments.connectDevice(
    randomUUID(),
    "new-device-fixture",
    {
      name: "Go device",
      os: "linux",
      version: "24.04",
      architecture: "amd64",
      cpu: "Test CPU",
      logicalCpu: 4,
      memoryMiB: 8192,
      diskMiB: 8192,
      addresses: [],
      backends: [],
      collectedAt: new Date(f.now).toISOString(),
    },
    "Go device",
    f.now,
  );
  const bind = () =>
    enrollments.bindExistingDevice(
      f.machine,
      enrolled.enrollmentId!,
      f.users.adminId,
      randomUUID(),
      f.now,
    );
  await Promise.all([bind(), bind()]);
  expect(await frozen()).toEqual(ready);
  const after = await inventory.listMachineDependencies();
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({
    machineId: f.machine,
    deviceBindingRequired: false,
    deviceEnrollmentId: enrolled.enrollmentId,
  });
  const original = f.db.batchTransaction.bind(f.db);
  let raced = false;
  vi.spyOn(f.db, "batchTransaction").mockImplementation(async (statements) => {
    if (!raced) {
      raced = true;
      await f.db.run(
        "UPDATE host_enrollments SET device_last_seen_at_ms=device_last_seen_at_ms+1 WHERE machine_id=?",
        [f.machine],
      );
    }
    return original(statements);
  });
  await inventory.updateBudget({
    machineId: f.machine,
    expectedVersion: after[0]!.version,
    budget: { maximum, attendedMaximum: attended, blockWhileInUse: false },
    systemReserve: after[0]!.systemReserve,
    operatorId: f.users.adminId,
    requestId: randomUUID(),
  });
  expect(raced).toBe(true);
  expect(
    await f.db.get(
      `SELECT json_extract(config_json,'$.rootCapacityLimit.cpuMillis') cpu
    FROM nodes WHERE machine_id=?`,
      [f.machine],
    ),
  ).toEqual({ cpu: 1000n });
  const [updated] = await inventory.listMachineDependencies();
  expect(updated).toMatchObject({
    machineId: f.machine,
    budget: { maximum, attendedMaximum: attended, blockWhileInUse: false },
    deviceBindingRequired: false,
  });
  expect(await frozen()).toEqual(ready);
  expect(await f.db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("rechecks controller maintenance in the transaction that reserves a ticket", async () => {
  const f = await fixture();
  const tickets = f.tickets();
  const ticket = await tickets.acquire(f.users.consumerId, randomUUID(), {
    image: { versionId: f.users.imageVersionId },
    resources: { ...zero, cpuMillis: 500, memoryMiB: 512 },
    networkProfileId: f.users.networkProfileId,
    lease: { requestedSeconds: 900, maximumLifetimeSeconds: 1800 },
  });
  const transaction = f.db.commitFoundationTicket.bind(f.db);
  let raced = false;
  vi.spyOn(f.db, "commitFoundationTicket").mockImplementation(async (write) => {
    if (
      !raced &&
      write.companionStatements.some((statement) =>
        statement.sql.includes("INSERT INTO capacity_claims"),
      )
    ) {
      raced = true;
      await f.db.run(
        "UPDATE system_maintenance SET paused=1 WHERE singleton=1",
      );
    }
    return transaction(write);
  });
  await tickets.reserveNext();
  expect(raced).toBe(true);
  expect(
    await f.db.get("SELECT id FROM allocations WHERE ticket_id=?", [
      ticket.ticketId,
    ]),
  ).toBeUndefined();
});
