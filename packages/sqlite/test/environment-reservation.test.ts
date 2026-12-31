import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { EnvironmentAcquireRequest } from "@hitchlet/contracts";
import type {
  EnvironmentDisks,
  EnvironmentPlacementFacts,
} from "@hitchlet/scheduling";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteHitchletTicketLedger,
  SQLiteTicketStore,
} from "@hitchlet/sqlite/tickets";
import {
  RequestAdmission,
  TicketCandidateMatcher,
  TicketScheduler,
} from "@hitchlet/ticket-admission";

const dirs: { path: string; db?: Storage }[] = [];

afterEach(async () => {
  for (const { path, db } of dirs.splice(0)) {
    await db?.close();
    await rm(path, { recursive: true, force: true });
  }
});

/** Uses real Ticket transactions and a disposable Storage and native-claim test adapter. */
async function fixture(restoreExecution: EnvironmentDisks["restoreExecution"]) {
  const path = await mkdtemp(join(tmpdir(), "hitchlet-versioned-reservation-"));
  const entry: (typeof dirs)[number] = { path };
  dirs.push(entry);
  const db = (entry.db = await openStorage(path));
  const { consumerId, imageVersionId, networkProfileId } =
    await initializeSimulatorLedger(db);
  const node = await db.get<{ runtime_identity_id: string }>(
    "SELECT runtime_identity_id FROM nodes",
  );
  if (!node) throw new Error("Simulator fixture did not register a node");
  const execution = {
    checkpointId: randomUUID(),
    nativeId: "saved-native-vm",
    runtimeIdentityId: node.runtime_identity_id,
  };
  const disks: EnvironmentDisks = {
    checkoutId: randomUUID(),
    system: {
      imageVersionId,
      kind: "container",
      os: "linux",
      architecture: "amd64",
      versionId: "system-at-return",
      digests: ["system"],
    },
    workspaces: [
      { slotId: "code", name: "Code", versionId: "v1", digests: ["code"] },
      {
        slotId: "data",
        name: "Data",
        versionId: "v2",
        digests: ["data", "parent"],
      },
    ],
    restoreExecution,
    ...(restoreExecution === "off" ? {} : { execution }),
  };
  await db.run(
    "CREATE TABLE fixture_sources(checkout_id TEXT PRIMARY KEY, consumer_id TEXT NOT NULL, resident INTEGER NOT NULL, native_id TEXT NOT NULL, execution_owner TEXT REFERENCES leases(id)) STRICT",
  );
  await db.run(
    "CREATE TABLE fixture_pins(ticket_id TEXT NOT NULL REFERENCES tickets(id), slot_id TEXT NOT NULL, version_id TEXT NOT NULL, PRIMARY KEY(ticket_id,slot_id)) STRICT",
  );
  await db.run(
    "INSERT INTO fixture_sources(checkout_id,consumer_id,resident,native_id) VALUES(?,?,?,?)",
    [
      disks.checkoutId!,
      consumerId,
      Number(restoreExecution === "require"),
      execution.nativeId,
    ],
  );
  const store = new SQLiteTicketStore(db, new SQLiteHitchletTicketLedger(db), {
    pin: (ticketId, owner, selection) =>
      [{ ...selection.system, slotId: "system" }, ...selection.workspaces].map(
        (slot) => ({
          kind: "run",
          sql: "INSERT INTO fixture_pins SELECT ?,?,? FROM fixture_sources WHERE checkout_id=? AND consumer_id=?",
          params: [
            ticketId,
            slot.slotId,
            slot.versionId,
            selection.checkoutId!,
            owner,
          ],
          expectChanges: 1,
        }),
      ),
    reserve: (reservation, selection, binding) => [
      binding.kind === "execution"
        ? {
            kind: "run",
            sql: "UPDATE fixture_sources SET execution_owner=? WHERE checkout_id=? AND native_id=? AND resident=1 AND execution_owner IS NULL",
            params: [
              reservation.leaseId,
              selection!.checkoutId!,
              binding.nativeId,
            ],
            expectChanges: 1,
          }
        : {
            kind: "run",
            sql: "UPDATE fixture_sources SET resident=1 WHERE checkout_id=? AND resident=1",
            params: [selection!.checkoutId!],
            expectChanges: 1,
          },
    ],
  });
  const reported: Map<string, "local" | "site"> = new Map([
    ["system", "local"],
    ["code", "local"],
    ["data", "local"],
    ["parent", "site"],
  ]);
  const matching = new TicketCandidateMatcher(store, {
    executionEnabled: (mode) => mode === "simulator",
    validAttestedCapability: () => true,
    environmentContractReason: () => null,
    supportsPlacementArtifactAccess: () => true,
    observeEnvironment: async (): Promise<EnvironmentPlacementFacts> => ({
      disk: { kind: "ready", fence: "fixture-data-and-capacity" },
      locations: reported,
      ...(restoreExecution === "require"
        ? {
            execution: {
              ...execution,
              proof: { kind: "ready", fence: "fixture-native-owner" },
            },
          }
        : {}),
    }),
  });
  const admission = RequestAdmission.from(store, matching, {
    now: Date.now,
    id: randomUUID,
    onQueued: () => undefined,
    resolveEnvironmentDisks: async () => disks,
  });
  const staging: string[] = [];
  const scheduler = new TicketScheduler(store, matching, {
    installationId: undefined,
    controllerEpoch: 1,
    now: Date.now,
    id: randomUUID,
    provisioningDeadline: (now, seconds) => now + seconds * 1_000,
    stageData: async ({ ticketId }) => {
      staging.push(ticketId);
    },
  });
  const request: EnvironmentAcquireRequest = {
    environment: { mode: "image", versionId: imageVersionId },
    networkProfileId,
  };
  return {
    db,
    consumerId,
    disks,
    request,
    admission,
    scheduler,
    reported,
    staging,
  };
}

it("pins every version with the Ticket and rechecks the last parent before committing compute", async () => {
  const {
    db,
    consumerId,
    disks,
    request,
    admission,
    scheduler,
    reported,
    staging,
  } = await fixture("off");
  expect(await admission.preview(consumerId, request)).toMatchObject({
    availability: "temporarily_unavailable",
    reasons: expect.arrayContaining(["environment_data_pending"]),
  });
  expect(staging).toEqual([]);
  await db.run("UPDATE fixture_sources SET consumer_id=?", [randomUUID()]);
  await expect(
    admission.acquire(consumerId, "waiting-disks", request),
  ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
  expect(await db.all("SELECT id FROM tickets")).toEqual([]);
  expect(await db.all("SELECT ticket_id FROM fixture_pins")).toEqual([]);
  await db.run("UPDATE fixture_sources SET consumer_id=?", [consumerId]);
  const { ticketId } = await admission.acquire(
    consumerId,
    "waiting-disks",
    request,
  );
  expect(
    await db.all(
      "SELECT slot_id,version_id FROM fixture_pins WHERE ticket_id=? ORDER BY slot_id",
      [ticketId],
    ),
  ).toEqual([
    { slot_id: "code", version_id: "v1" },
    { slot_id: "data", version_id: "v2" },
    { slot_id: "system", version_id: "system-at-return" },
  ]);
  expect(await scheduler.reserveNext()).toBeNull();
  expect(staging).toEqual([ticketId]);

  // The advisory report becomes stale before the store obtains the write lock.
  reported.set("parent", "local");
  expect(await scheduler.reserveNext()).toBeNull();
  for (const table of [
    "allocations",
    "leases",
    "capacity_claims",
    "operations",
  ])
    expect(await db.get(`SELECT count(*) AS total FROM ${table}`)).toEqual({
      total: 0n,
    });
  expect(
    await db.get("SELECT phase FROM tickets WHERE id=?", [ticketId]),
  ).toEqual({ phase: "queued" });

  await db.run("UPDATE fixture_sources SET resident=1 WHERE checkout_id=?", [
    disks.checkoutId!,
  ]);
  expect(await scheduler.reserveNext()).toMatchObject({ ticketId });
  expect(
    await db.get(
      "SELECT json_extract(intent_json,'$.environment.kind') AS method FROM operations",
    ),
  ).toEqual({ method: "disk" });
});

it("commits one new lease for concurrent requests to resume the same native execution", async () => {
  const { db, consumerId, disks, request, admission, scheduler } =
    await fixture("require");
  const tickets = await Promise.all([
    admission.acquire(consumerId, "one", request),
    admission.acquire(consumerId, "two", request),
  ]);
  const results = await Promise.all([
    scheduler.reserveNext(),
    scheduler.reserveNext(),
  ]);
  const winner = results.find((result) => result !== null);
  if (!winner) throw new Error("Neither placement won");
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await scheduler.reserveNext()).toBeNull();
  expect(await db.get("SELECT count(*) AS total FROM capacity_claims")).toEqual(
    { total: 1n },
  );
  const loser = tickets.find((ticket) => ticket.ticketId !== winner.ticketId);
  expect(
    await db.get("SELECT phase FROM tickets WHERE id=?", [loser!.ticketId]),
  ).toEqual({ phase: "queued" });
  expect(await db.all("SELECT id,ticket_id FROM leases")).toEqual([
    {
      ...(await db.get("SELECT execution_owner AS id FROM fixture_sources")),
      ticket_id: winner.ticketId,
    },
  ]);
  expect(
    await db.get(
      "SELECT json_extract(intent_json,'$.environment.nativeId') AS instance FROM operations",
    ),
  ).toEqual({ instance: disks.execution!.nativeId });
});
