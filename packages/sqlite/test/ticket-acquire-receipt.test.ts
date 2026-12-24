import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { acquireRequestHash, type AcquireRequest } from "@hitchlet/contracts";
import { AcquireClosedError } from "@hitchlet/contracts/application-errors";
import { RequestAdmission } from "@hitchlet/ticket-admission";
import { openStorage, type Storage } from "@hitchlet/sqlite";
import type { SqlValue } from "@hitchlet/sqlite/protocol";
import { pruneHistory } from "../src/maintenance/history-retention.js";
import { SQLiteTicketStore } from "../src/tickets/reservation-store.js";
import type { TicketPlacementMatcher } from "@hitchlet/contracts/ticket-admission";

const consumerId = "10000000-0000-4000-8000-000000000001";
const imageId = "20000000-0000-4000-8000-000000000001";
const imageVersionId = "20000000-0000-4000-8000-000000000002";
const networkProfileId = "30000000-0000-4000-8000-000000000001";
const networkRevisionId = "30000000-0000-4000-8000-000000000002";
const ticketId = "60000000-0000-4000-8000-000000000001";
const request: AcquireRequest = {
  image: { versionId: imageVersionId },
  resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
  networkProfileId,
};
const requestHash: string = acquireRequestHash(request, true);

const dayMs = 86_400_000;
const now = 1_800_000_000_000;

/** Disposable real SQLite worker plus its directory. */
interface Fixture {
  readonly path: string;
  storage: Storage;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.storage.close().catch(() => undefined);
    await rm(fixture.path, { recursive: true, force: true });
  }
});

/**
 * Creates an isolated SQLite directory with the migrated schema.
 * @returns The disposable fixture.
 */
async function openFixture(): Promise<Fixture> {
  const path: string = await mkdtemp(
    join(tmpdir(), "hitchlet-acquire-receipt-"),
  );
  const storage: Storage = await openStorage(path);
  const fixture: Fixture = { path, storage };
  fixtures.push(fixture);
  return fixture;
}

/**
 * Provides the ReservationContractWriter expected by the store without using it.
 * @returns Stub ledger writes that fail when unexpectedly invoked.
 */
function unusedContracts() {
  const unused = async (): Promise<void> => {
    throw new Error("Foundation ledger writes are unused");
  };
  return { issue: unused, issueChild: unused, begin: unused };
}

/**
 * Provides a matcher that fails if lookup or withdrawal attempts to schedule.
 * @returns Stub placement matcher.
 */
function unusedMatcher(): TicketPlacementMatcher {
  const unused = async (): Promise<never> => {
    throw new Error("Placement must not be invoked by receipt lookup");
  };
  return { findCandidates: unused, decide: unused };
}

/**
 * Creates the admission service backed by the real SQLite ticket store.
 * @param storage - Storage holding the authoritative receipt key.
 * @returns The real SQLite store and admission service.
 */
function createAdmission(storage: Storage): {
  store: SQLiteTicketStore;
  admission: RequestAdmission;
} {
  const store: SQLiteTicketStore = new SQLiteTicketStore(
    storage,
    unusedContracts(),
  );
  const admission: RequestAdmission = RequestAdmission.from(
    store,
    unusedMatcher(),
    {
      now: () => now,
      id: () => "60000000-0000-4000-8000-0000000000ff",
      onQueued: () => undefined,
    },
  );
  return { store, admission };
}

/**
 * Seeds the minimum rows needed to prune one old released Ticket.
 * @param storage - Fixture storage.
 * @param options - Additional historical facts to vary the cleanup evidence.
 */
async function seedReleasedTicket(
  storage: Storage,
  options: {
    cleanupStatus?: "complete" | "not_needed";
    terminalReason?: string | null;
  } = {},
): Promise<void> {
  const releasedAtMs = now - 181 * dayMs;
  const createdAtMs = releasedAtMs - 1_000;
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,role,status,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,?,'agent','consumer','active','{}','{}',?,?)",
      params: [consumerId, "one", now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO images(id,name,created_at_ms) VALUES(?,?,?)",
      params: [imageId, "image", now],
    },
    {
      kind: "run",
      sql: "INSERT INTO image_versions(id,image_id,version,status,manifest_json,created_at_ms,published_at_ms) VALUES(?,?,'1','published','{}',?,?)",
      params: [imageVersionId, imageId, now, now],
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profiles(id,name,created_at_ms) VALUES(?,?,?)",
      params: [networkProfileId, "network", now],
    },
    {
      kind: "run",
      sql: "INSERT INTO network_profile_revisions(id,profile_id,revision,policy_json,created_at_ms) VALUES(?,?,1,'{}',?)",
      params: [networkRevisionId, networkProfileId, now],
    },
    {
      kind: "run",
      sql: "UPDATE network_profiles SET current_revision_id=? WHERE id=?",
      params: [networkRevisionId, networkProfileId],
    },
    {
      kind: "run",
      sql: "INSERT INTO tickets(id,consumer_id,phase,image_version_id,network_profile_revision_id,terminal_reason,cleanup_status,request_json,request_hash,accepted_contract_json,requested_cpu_millis,requested_memory_mib,requested_scratch_mib,version,created_at_ms,updated_at_ms,queue_deadline_ms,released_at_ms) VALUES(?,?,'released',?,?,?,?, '{}',?,'{}',500,512,0,1,?,?,?,?)",
      params: [
        ticketId,
        consumerId,
        imageVersionId,
        networkRevisionId,
        options.terminalReason === undefined
          ? "consumer_cancel"
          : options.terminalReason,
        options.cleanupStatus ?? "complete",
        requestHash,
        createdAtMs,
        releasedAtMs,
        createdAtMs + 60_000,
        releasedAtMs,
      ],
    },
    {
      kind: "run",
      sql: "INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,ticket_id,response_status,safe_response_json,created_at_ms,retain_until_ms) VALUES(?,'tickets.acquire',?,?,?,202,?,?,?)",
      params: [
        consumerId,
        "old-acquire",
        requestHash,
        ticketId,
        JSON.stringify({ ticketId, phase: "queued" }),
        createdAtMs,
        createdAtMs + 180 * dayMs,
      ],
    },
  ]);
}

/**
 * Seeds the single consumer that owns the receipt key.
 * @param storage - Fixture storage.
 */
async function seedConsumer(storage: Storage): Promise<void> {
  await storage.run(
    "INSERT INTO consumers(id,name,kind,role,status,authorization_json,quota_json,created_at_ms,updated_at_ms) VALUES(?,?,'agent','consumer','active','{}','{}',?,?)",
    [consumerId, "one", now, now],
  );
}

/**
 * Wraps storage with per-method request counters.
 * @param storage - Real storage to forward every call to.
 * @returns The wrapped storage and counters.
 */
function countedStorage(storage: Storage): {
  wrapped: Storage;
  counts: { get: number; all: number; run: number; batch: number };
} {
  const counts = { get: 0, all: 0, run: 0, batch: 0 };
  const wrapped: Storage = {
    run: async (sql: string, params?: readonly SqlValue[]) => {
      counts.run++;
      return storage.run(sql, params);
    },
    get: async <T = Record<string, SqlValue>>(
      sql: string,
      params?: readonly SqlValue[],
    ) => {
      counts.get++;
      return storage.get<T>(sql, params);
    },
    all: async <T = Record<string, SqlValue>>(
      sql: string,
      params?: readonly SqlValue[],
    ) => {
      counts.all++;
      return storage.all<T>(sql, params);
    },
    batchTransaction: (statements) => {
      counts.batch++;
      return storage.batchTransaction(statements);
    },
    commitFoundationTicket: (write) => storage.commitFoundationTicket(write),
    backup: (destination) => storage.backup(destination),
    check: () => storage.check(),
    close: () => storage.close(),
  };
  return { wrapped, counts };
}

it("seals an undecided consumer key atomically and repeats the original closure", async () => {
  const fixture = await openFixture();
  await seedConsumer(fixture.storage);
  const { store } = createAdmission(fixture.storage);
  const sealed = await store.withdrawAcquire(
    consumerId,
    "withdrawn-key",
    requestHash,
    now,
  );
  expect(sealed).toEqual({
    requestHash,
    ticketId: null,
    closed: { reason: "withdrawn", closedAtMs: now, ticketId: null },
  });
  const repeated = await store.withdrawAcquire(
    consumerId,
    "withdrawn-key",
    requestHash,
    now + 5_000,
  );
  expect(repeated).toEqual(sealed);
  const row = await fixture.storage.get<{
    request_hash: string;
    ticket_id: string | null;
    response_status: bigint;
    safe_response_json: string;
    retain_until_ms: bigint;
  }>(
    "SELECT request_hash,ticket_id,response_status,safe_response_json,retain_until_ms FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
    [consumerId, "withdrawn-key"],
  );
  expect(row).toMatchObject({
    request_hash: requestHash,
    ticket_id: null,
    response_status: 200n,
  });
  expect(JSON.parse(row!.safe_response_json)).toEqual({
    operationOutcome: "closed",
    reason: "withdrawn",
    ticketId: null,
    closedAtMs: now,
  });
  expect(row!.retain_until_ms).toBe(BigInt(Number.MAX_SAFE_INTEGER));

  const { admission } = createAdmission(fixture.storage);
  await expect(
    admission.lookupAcquire(consumerId, "withdrawn-key", requestHash),
  ).resolves.toEqual({
    outcome: "closed",
    requestHash,
    reason: "withdrawn",
    ticketId: null,
    closedAt: new Date(now).toISOString(),
  });
  const late = await admission
    .acquire(consumerId, "withdrawn-key", request, { automaticLease: true })
    .catch((error: unknown): unknown => error);
  expect(late).toBeInstanceOf(AcquireClosedError);
  expect(late).toMatchObject({
    code: "acquire_closed",
    operationOutcome: "closed",
    closed: { reason: "withdrawn", ticketId: null },
  });
  expect(
    await fixture.storage.get("SELECT count(*) AS n FROM tickets"),
  ).toEqual({ n: 0n });
});

it("compresses the original acquire key when history retention prunes its Ticket", async () => {
  const fixture = await openFixture();
  await seedReleasedTicket(fixture.storage, {
    cleanupStatus: "complete",
    terminalReason: "consumer_cancel",
  });
  const pruned = await pruneHistory(fixture.storage, now);
  expect(pruned.tickets).toBe(1);
  expect(
    await fixture.storage.get("SELECT id FROM tickets WHERE id=?", [ticketId]),
  ).toBeUndefined();

  const row = await fixture.storage.get<{
    ticket_id: string | null;
    response_status: bigint;
    safe_response_json: string;
    retain_until_ms: bigint;
  }>(
    "SELECT ticket_id,response_status,safe_response_json,retain_until_ms FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
    [consumerId, "old-acquire"],
  );
  expect(row?.ticket_id).toBeNull();
  expect(row?.response_status).toBe(200n);
  expect(row?.retain_until_ms).toBe(BigInt(Number.MAX_SAFE_INTEGER));
  expect(JSON.parse(row!.safe_response_json)).toEqual({
    operationOutcome: "closed",
    reason: "history_retention",
    ticketId,
    closedAtMs: now,
    cleanup: {
      releasedAtMs: now - 181 * dayMs,
      cleanupStatus: "complete",
      terminalReason: "consumer_cancel",
      allocationIds: [],
      operationIds: [],
    },
  });

  const { store, admission } = createAdmission(fixture.storage);
  expect(await store.admissionReceipt(consumerId, "old-acquire")).toEqual({
    requestHash,
    ticketId: null,
    closed: {
      reason: "history_retention",
      closedAtMs: now,
      ticketId,
      cleanup: {
        releasedAtMs: now - 181 * dayMs,
        cleanupStatus: "complete",
        terminalReason: "consumer_cancel",
        allocationIds: [],
        operationIds: [],
      },
    },
  });
  const expectedDecision = {
    outcome: "closed",
    requestHash,
    reason: "history_retention",
    ticketId,
    closedAt: new Date(now).toISOString(),
    cleanup: {
      releasedAt: new Date(now - 181 * dayMs).toISOString(),
      cleanupStatus: "complete",
      terminalReason: "consumer_cancel",
      allocationIds: [],
      operationIds: [],
    },
  };
  await expect(
    admission.lookupAcquire(consumerId, "old-acquire", requestHash),
  ).resolves.toEqual(expectedDecision);

  const late = await admission
    .acquire(consumerId, "old-acquire", request, { automaticLease: true })
    .catch((error: unknown): unknown => error);
  expect(late).toBeInstanceOf(AcquireClosedError);
  expect(late).toMatchObject({
    code: "acquire_closed",
    operationOutcome: "closed",
    closed: {
      reason: "history_retention",
      ticketId,
      cleanup: { cleanupStatus: "complete", terminalReason: "consumer_cancel" },
    },
  });
  expect(
    await fixture.storage.get("SELECT count(*) AS n FROM tickets"),
  ).toEqual({ n: 0n });

  // Reopen the real ledger to prove the compressed terminal key survives restart.
  await fixture.storage.close();
  fixture.storage = await openStorage(fixture.path);
  const restarted = createAdmission(fixture.storage);
  await expect(
    restarted.admission.lookupAcquire(consumerId, "old-acquire", requestHash),
  ).resolves.toEqual(expectedDecision);
  await expect(
    restarted.admission.withdrawAcquire(consumerId, "old-acquire", request),
  ).resolves.toEqual(expectedDecision);

  // A historical key whose receipt cannot be proven is reported as unknown, not
  // as an invented closure or a fresh acceptance.
  await fixture.storage.run(
    "DELETE FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
    [consumerId, "old-acquire"],
  );
  await expect(
    restarted.admission.lookupAcquire(consumerId, "old-acquire", requestHash),
  ).resolves.toEqual({ outcome: "unknown", requestHash });
});

it("reads one key through the primary index with one request even beside many keys", async () => {
  const fixture = await openFixture();
  await seedReleasedTicket(fixture.storage);
  await fixture.storage.run(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 2000)
     INSERT INTO idempotency_keys(consumer_id,route_scope,idempotency_key,request_hash,response_status,safe_response_json,created_at_ms,retain_until_ms)
     SELECT ?, 'tickets.acquire', 'bulk-'||n, ?, 200, '{"operationOutcome":"rejected","code":"invalid_request"}', ?, ? FROM seq`,
    [consumerId, requestHash, now - 1_000, now + dayMs],
  );
  const { wrapped, counts } = countedStorage(fixture.storage);
  const { admission } = createAdmission(wrapped);
  await expect(
    admission.lookupAcquire(consumerId, "old-acquire", requestHash),
  ).resolves.toMatchObject({
    outcome: "accepted",
    ticketId,
    requestHash,
  });
  expect(counts).toEqual({ get: 1, all: 0, run: 0, batch: 0 });

  const plan = await fixture.storage.all<{ detail: string }>(
    "EXPLAIN QUERY PLAN SELECT request_hash,ticket_id,safe_response_json FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
    [consumerId, "old-acquire"],
  );
  const text: string = plan.map((row) => row.detail).join(" | ");
  expect(text).toMatch(/SEARCH idempotency_keys USING (COVERING )?INDEX/);
  expect(text).not.toMatch(/SCAN idempotency_keys/);
  expect(text).toContain(
    "consumer_id=? AND route_scope=? AND idempotency_key=?",
  );
});
