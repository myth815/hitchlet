import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import { initializeSimulatorLedger } from "@hitchlet/sqlite/administration";
import {
  SQLiteManagedNetworks,
  reserveManagedNetwork,
} from "@hitchlet/sqlite/managed-networks";
import { SQLiteTicketTerminationStore } from "../src/tickets/termination-store.js";

let dir: string;
let db: Storage;
afterEach(async () => {
  await db?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

const access = { gatewayId: "gateway", groupId: "group" };
const project = { name: "Pair", lifetime: "while_in_use" } as const;

async function setup() {
  dir = await mkdtemp(join(tmpdir(), "hitchlet-network-"));
  db = await openStorage(dir);
  const seed = await initializeSimulatorLedger(db);
  const first = seed.consumerId,
    second = randomUUID(),
    networkId = randomUUID();
  await db.run(
    `INSERT INTO consumers(id,name,kind,authorization_json,quota_json,created_at_ms,updated_at_ms)
    SELECT ?, 'another', kind,authorization_json,quota_json,created_at_ms,updated_at_ms FROM consumers WHERE id=?`,
    [second, first],
  );
  const networks = new SQLiteManagedNetworks(db);
  const end = new SQLiteTicketTerminationStore(db);
  function issue(
    ticketId: string,
    consumerId: string,
    options: Partial<NetworkAdmission> = {},
  ) {
    const now = Date.now();
    return db.batchTransaction([
      {
        kind: "run",
        sql: `INSERT INTO tickets(id,consumer_id,image_version_id,network_profile_revision_id,
        request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,
        requested_scratch_mib,created_at_ms,queue_deadline_ms)
        SELECT ?,?,?,current_revision_id,'{}',?,'{}',500,512,0,?,? FROM network_profiles WHERE id=?`,
        params: [
          ticketId,
          consumerId,
          seed.imageVersionId,
          "a".repeat(64),
          now,
          now + 60000,
          seed.networkProfileId,
        ],
        expectChanges: 1,
      },
      ...reserveManagedNetwork(
        ticketId,
        { networkId, ownerId: consumerId, access, nodeIds: [], ...options },
        now,
      ),
    ]);
  }
  const cancel = (ticketId: string, consumerId: string) =>
    end.cancelQueued({
      ticketId,
      consumerId,
      version: 1,
      reason: "consumer_cancel",
      now: Date.now(),
    });
  return { first, second, networkId, networks, issue, cancel, end };
}

it("keeps the network for an earlier join without sharing Ticket ownership or the owner's close command", async () => {
  const { first, second, networkId, networks, issue, cancel, end } =
    await setup();
  const a = randomUUID(),
    b = randomUUID();
  await issue(a, first, { create: project });
  expect(await networks.list(second)).toEqual([]);
  expect(await networks.get(networkId, second)).toMatchObject({
    shareable: true,
    access,
  });
  for (const mismatch of [
    { ownerId: first },
    { access: { ...access, groupId: "another" } },
    { access: { ...access, gatewayId: "another" } },
  ]) {
    await expect(issue(b, second, mismatch)).rejects.toMatchObject({
      code: "STORAGE_CAS_FAILED",
    });
    expect(
      await db.get("SELECT id FROM tickets WHERE id=?", [b]),
    ).toBeUndefined();
  }
  await issue(b, second);
  expect(await end.cancelTarget(a, second)).toBeUndefined();
  expect(await end.cancelTarget(b, first)).toBeUndefined();
  await cancel(a, first);
  expect(await networks.list(first)).toEqual([]);
  expect(await networks.list(second)).toMatchObject([
    { id: networkId, shareable: true },
  ]);
  expect(await networks.beginClose(networkId, first)).toBe(false);
  await cancel(b, second);
  expect(await networks.get(networkId, first)).toBeUndefined();
  expect(await networks.beginClose(networkId, first)).toBe(false);
  expect(await networks.closing()).toMatchObject([{ id: networkId }]);
  await expect(issue(randomUUID(), first)).rejects.toMatchObject({
    code: "STORAGE_CAS_FAILED",
  });
});

it("stops joins at release intent, retaining pending attachment and journal across rollback and restart", async () => {
  const { first, second, networkId, networks, issue } = await setup();
  const a = randomUUID(),
    b = randomUUID();
  await issue(a, first, { create: project });
  await db.run("UPDATE tickets SET phase='provisioning' WHERE id=?", [a]);
  await networks.beginAttach(a, "10.0.0.2");
  await networks.claimEffect(networkId, "network");
  const release = {
    kind: "run",
    sql: "UPDATE tickets SET phase='releasing',terminal_reason='consumer_release',cleanup_status='pending' WHERE id=?",
    params: [a],
    expectChanges: 1,
  } as const;
  await expect(
    db.batchTransaction([
      release,
      {
        kind: "run",
        sql: "UPDATE tickets SET version=2 WHERE 0",
        expectChanges: 1,
      },
    ]),
  ).rejects.toMatchObject({ code: "STORAGE_CAS_FAILED" });
  expect(await networks.get(networkId, second)).toMatchObject({
    shareable: true,
  });
  await db.batchTransaction([release]);
  await db.close();
  db = await openStorage(dir);
  const resumed = new SQLiteManagedNetworks(db);
  expect(await resumed.get(networkId, second)).toBeUndefined();
  expect(await resumed.list(first)).toEqual([]);
  expect(await resumed.closing()).toEqual([]);
  expect(await resumed.member(a)).toMatchObject({
    state: "attaching",
    address: "10.0.0.2",
    network: { attempted: ["network"] },
  });
  await expect(issue(b, second)).rejects.toMatchObject({
    code: "STORAGE_CAS_FAILED",
  });
  expect(
    await db.get("SELECT id FROM tickets WHERE id=?", [b]),
  ).toBeUndefined();
  await resumed.detached(a);
  await resumed.detached(a);
  expect(await resumed.closing()).toMatchObject([
    { id: networkId, attempted: ["network"] },
  ]);
  expect(await db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("keeps newly requested persistent networks owner-only and manually closable", async () => {
  const { first, second, networkId, networks, issue, cancel } = await setup();
  const a = randomUUID();
  await issue(a, first, { create: { ...project, lifetime: "persistent" } });
  await cancel(a, first);
  expect(await networks.list(first)).toEqual([
    { id: networkId, name: "Pair", lifetime: "persistent", state: "open" },
  ]);
  expect(await networks.get(networkId, second)).toBeUndefined();
  await expect(issue(randomUUID(), second)).rejects.toMatchObject({
    code: "STORAGE_CAS_FAILED",
  });
  expect(await networks.beginClose(networkId, second)).toBe(false);
  expect(await networks.beginClose(networkId, first)).toBe(true);
});

it("migrates v4 without making any historical gateway, group or route journal shared", async () => {
  dir = await mkdtemp(join(tmpdir(), "hitchlet-v4-"));
  const raw = new Database(join(dir, "hitchlet.sqlite"));
  const owner = randomUUID();
  try {
    for (const schema of ["schema", "managed-networks", "project-workspaces"])
      raw.exec(
        await readFile(
          new URL("../src/" + schema + ".sql", import.meta.url),
          "utf8",
        ),
      );
    raw
      .prepare(
        "INSERT INTO consumers(id,name,kind,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,'old','human','{}','{}',1,1)",
      )
      .run(owner);
    for (const lifetime of ["while_in_use", "persistent"])
      raw
        .prepare(
          `INSERT INTO managed_networks(id,owner_consumer_id,name,lifetime,gateway_id,group_id,upstream_id,native_attempts_json,created_at_ms)
        VALUES(?,?,'old',?,'og','old-group','ref','{"network":1}',1)`,
        )
        .run(randomUUID(), owner, lifetime);
    expect(raw.pragma("user_version", { simple: true })).toBe(4);
  } finally {
    raw.close();
  }
  db = await openStorage(dir);
  const networks = new SQLiteManagedNetworks(db);
  const rows = await networks.list(owner);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.shareable).toBeUndefined();
    expect(await networks.get(row.id, randomUUID())).toBeUndefined();
    expect(await networks.get(row.id, owner)).toMatchObject({
      access: { gatewayId: "og", groupId: "old-group" },
      upstreamId: "ref",
      attempted: ["network"],
    });
    expect(await networks.beginClose(row.id, owner)).toBe(true);
  }
  expect(await db.all("PRAGMA foreign_key_check")).toEqual([]);
});
