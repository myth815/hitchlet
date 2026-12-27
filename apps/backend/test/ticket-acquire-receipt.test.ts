import { roleScopes } from "@hitchlet/access";
import { fixtureLogto } from "./fixtures/logto.js";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { acquireRequestHash } from "@hitchlet/contracts";
import type {
  AcquireRequest,
  PreparedConsumerAcquireCommand,
} from "@hitchlet/contracts/public";
import { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import {
  openStorage,
  openStorageWithWorker,
  type Storage,
} from "@hitchlet/sqlite";
import { pruneHistory } from "@hitchlet/sqlite/maintenance";
import { buildApp } from "../src/bootstrap/storage.js";
import { loadConfig } from "../src/bootstrap/config.js";
import { createOperationWorker } from "../src/bootstrap/sqlite/operation-worker.js";
import { PersistentSimulator } from "../src/bootstrap/providers/simulator.js";
import { createTicketService } from "../src/bootstrap/sqlite/tickets.js";

/** Durable identities of one initialized Simulator installation. */
interface SeededInstallation {
  readonly dir: string;
  readonly consumerId: string;
  readonly consumerToken: string;
  readonly logto: Awaited<ReturnType<typeof fixtureLogto>>;
  readonly otherConsumerId: string;
  readonly request: AcquireRequest;
}

/** Live Controller components opened against one durable installation. */
interface Session {
  readonly seed: SeededInstallation;
  readonly storage: Storage;
  readonly app: Awaited<ReturnType<typeof buildApp>>;
  readonly origin: string;
  readonly client: HitchletClient;
  readonly tickets: ReturnType<typeof createTicketService>;
  readonly worker: ReturnType<typeof createOperationWorker>;
  close(): Promise<void>;
}

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/**
 * Extracts one captured field from the disposable Simulator seed output.
 * @param output - Captured setup output.
 * @param pattern - Expression containing one capture group.
 * @returns The requested fixture field.
 */
function seedField(output: string, pattern: RegExp): string {
  const value: string | undefined = output.match(pattern)?.[1];
  if (value === undefined) throw new Error("Incomplete Simulator fixture");
  return value;
}

/**
 * Creates a fresh installation using the real Simulator seed command.
 * @returns The durable identities shared by restarted Sessions.
 */
async function seedInstallation(): Promise<SeededInstallation> {
  const dir: string = await mkdtemp(
    join(tmpdir(), "hitchlet-acquire-receipt-"),
  );
  dirs.push(dir);
  const setup = spawnSync(
    process.execPath,
    [resolve("dist/cli/init-simulator.js")],
    { encoding: "utf8", env: { ...process.env, DATA_DIR: dir } },
  );
  expect(setup.status, setup.stderr).toBe(0);
  const consumerId = seedField(setup.stdout, /Consumer ID: (\S+)/);
  const otherConsumerId = randomUUID();
  const logto = await fixtureLogto(join(dir, "logto.json"));
  await logto.writeMachines({
    owner: { consumerId, scopes: roleScopes("consumer") },
    other: { consumerId: otherConsumerId, scopes: roleScopes("consumer") },
  });
  return {
    dir,
    consumerId,
    consumerToken: await logto.token("owner"),
    logto,
    otherConsumerId,
    request: {
      image: { versionId: seedField(setup.stdout, /Image version: (\S+)/) },
      resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
      networkProfileId: seedField(setup.stdout, /Network profile: (\S+)/),
      lease: { requestedSeconds: 900, maximumLifetimeSeconds: 3600 },
    },
  };
}

/**
 * Opens the real HTTP API, Ticket application and durable storage at one origin.
 * @param seed - Durable installation to open, or reopen after restart.
 * @param workerUrl - Optional fault fixture for the same native worker.
 * @param recoveryState - Runtime recovery state exposed by the HTTP entry point.
 * @returns Live components sharing the same SQLite ledger.
 */
async function openSession(
  seed: SeededInstallation,
  workerUrl?: URL,
  recoveryState?: () => "ready" | "recovering" | "unavailable",
): Promise<Session> {
  const storage: Storage =
    workerUrl === undefined
      ? await openStorage(seed.dir)
      : await openStorageWithWorker(seed.dir, workerUrl);
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const installation = await storage.get<{ installation_id: string }>(
      "SELECT installation_id FROM installations WHERE singleton=1",
    );
    if (installation === undefined)
      throw new Error("Simulator installation is missing");
    const tickets = createTicketService({
      storage,
      installationId: installation.installation_id,
    });
    const worker = createOperationWorker({
      storage,
      installationId: installation.installation_id,
      execution: new PersistentSimulator(join(seed.dir, "runtime")),
    });
    app = await buildApp(
      loadConfig({
        DATA_DIR: seed.dir,
        HITCHLET_LOGTO_FILE: seed.logto.configFile,
        SIMULATOR_DATA_DIR: join(seed.dir, "runtime"),
        EXECUTION_MODE: "simulator",
        HOST: "127.0.0.1",
        LOG_LEVEL: "silent",
      }),
      { storage, ...(recoveryState ? { recoveryState } : {}) },
    );
    const origin: string = await app.listen({ host: "127.0.0.1", port: 0 });
    const client = new HitchletClient(origin, {
      auth: { kind: "bearer", token: seed.consumerToken },
    });
    return {
      seed,
      storage,
      app,
      origin,
      client,
      tickets,
      worker,
      close: async (): Promise<void> => {
        await app?.close();
        await storage.close();
      },
    };
  } catch (error: unknown) {
    await app?.close().catch(() => undefined);
    await storage.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Wraps fetch so a successful write is received by the real Server while its response is lost.
 * @param target - Exact write pathname whose accepted response is discarded.
 * @returns Fetch implementation that fails only after the server commits.
 */
function dropAcceptedWrite(target: string): typeof fetch {
  return send;

  /**
   * Forwards the real request and discards the response of a successful selected write.
   * @param input - Real SDK request input.
   * @param init - Real SDK request options.
   * @returns Original response for every unselected request.
   */
  async function send(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const request = new Request(input, init);
    const response: Response = await fetch(request);
    if (
      request.method === "POST" &&
      new URL(request.url).pathname === target &&
      response.ok
    ) {
      await response.arrayBuffer();
      throw new TypeError("fixture lost the committed response");
    }
    return response;
  }
}

/**
 * Creates a client whose transport never reaches the server.
 * @param seed - Installation identity providing the base address and token.
 * @returns A client whose acquisition is stored locally but never sent.
 */
function unsentClient(seed: SeededInstallation): HitchletClient {
  return new HitchletClient("http://127.0.0.1:1", {
    auth: { kind: "bearer", token: seed.consumerToken },
    fetch: async (): Promise<Response> => {
      throw new TypeError("fixture network unavailable before send");
    },
  });
}

/**
 * Issues an additional consumer credential for cross-consumer isolation checks.
 * @param storage - Controller storage.
 * @param seed - Preconfigured fixture identities and owner grants.
 * @returns The new consumer identity and its bearer token.
 */
async function addConsumer(
  storage: Storage,
  seed: SeededInstallation,
): Promise<{ id: string; token: string }> {
  const id = seed.otherConsumerId;
  const now = Date.now();
  await storage.batchTransaction([
    {
      kind: "run",
      sql: "INSERT INTO consumers(id,name,kind,role,authorization_json,quota_json,created_at_ms,updated_at_ms) SELECT ?,?,'agent','consumer',authorization_json,quota_json,?,? FROM consumers WHERE id=?",
      params: [id, id, now, now, seed.consumerId],
      expectChanges: 1,
    },
  ]);
  return { id, token: await seed.logto.token("other") };
}

/**
 * Prepares the persisted original application command without reaching the server.
 * @param session - Live installation and consumer.
 * @param key - Original idempotency key for this application.
 * @returns The frozen command a consumer would persist before sending.
 */
async function preparedOnly(
  session: Session,
  key: string,
): Promise<PreparedConsumerAcquireCommand> {
  let prepared: PreparedConsumerAcquireCommand | undefined;
  await expect(
    unsentClient(session.seed).tickets.acquire(session.seed.request, {
      idempotencyKey: key,
      onPrepared: async (command): Promise<void> => {
        prepared = command;
      },
    }),
  ).rejects.toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
  if (prepared === undefined)
    throw new Error("Prepared command was not captured");
  return prepared;
}

it("replays an owned acquisition during recovery without writing a new decision", async () => {
  const seed = await seedInstallation();
  let recovery: "ready" | "recovering" = "ready";
  const session = await openSession(seed, undefined, () => recovery);
  try {
    const other = await addConsumer(session.storage, seed);
    const otherClient = new HitchletClient(session.origin, {
      auth: { kind: "bearer", token: other.token },
    });
    const key = randomUUID();
    const accepted = await session.client.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    await session.storage.run(
      "UPDATE consumers SET status='disabled' WHERE id=?",
      [other.id],
    );
    const rejectedKey = randomUUID();
    const rejected = {
      statusCode: 404,
      code: "not_found",
      operationOutcome: "rejected",
    };
    await expect(
      otherClient.tickets.acquire(seed.request, {
        idempotencyKey: rejectedKey,
      }),
    ).rejects.toMatchObject(rejected);
    const ledger = () =>
      session.storage.get(
        "SELECT (SELECT count(*) FROM tickets) AS tickets, (SELECT count(*) FROM idempotency_keys) AS receipts, (SELECT count(*) FROM allocations) AS allocations, (SELECT count(*) FROM operations) AS operations",
      );
    const before = await ledger();
    recovery = "recovering";

    await expect(
      session.client.tickets.acquire(seed.request, { idempotencyKey: key }),
    ).resolves.toMatchObject({ ticket: { id: accepted.ticket.id } });
    await expect(
      otherClient.tickets.acquire(seed.request, {
        idempotencyKey: rejectedKey,
      }),
    ).rejects.toMatchObject(rejected);
    await expect(
      session.client.tickets.acquire(
        { ...seed.request, access: { protocol: "none" } },
        { idempotencyKey: key },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "idempotency_key_reused",
    });
    for (const [client, idempotencyKey] of [
      [session.client, randomUUID()],
      [otherClient, key],
    ] as const) {
      await expect(
        client.tickets.acquire(seed.request, { idempotencyKey }),
      ).rejects.toMatchObject({
        statusCode: 503,
        code: "recovery_in_progress",
      });
    }
    const unauthenticated = await session.app.inject({
      method: "POST",
      url: "/v1/tickets",
      headers: { "idempotency-key": key },
      payload: seed.request,
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(await ledger()).toEqual(before);
  } finally {
    await session.close();
  }
});

it("recovers the original durable acquisition after SQLite loses its commit acknowledgement", async () => {
  const seed = await seedInstallation();
  const key = randomUUID();
  const session = await openSession(
    seed,
    new URL("./fixtures/sqlite-lost-commit-reply-worker.mjs", import.meta.url),
  );
  let prepared: PreparedConsumerAcquireCommand | undefined;
  try {
    await expect(
      session.client.tickets.acquire(seed.request, {
        idempotencyKey: key,
        onPrepared(command) {
          prepared = command;
        },
      }),
    ).rejects.toMatchObject({
      code: "storage_unavailable",
      statusCode: 503,
      operationOutcome: null,
    });
  } finally {
    await expect(session.close()).rejects.toMatchObject({
      code: "STORAGE_WORKER_FAILED",
    });
  }
  if (prepared === undefined)
    throw new Error("Missing original acquisition command");
  const reopened = await openSession(seed);
  try {
    const original = await reopened.client.tickets.lookupAcquire(prepared);
    if (original.outcome !== "accepted")
      throw new Error("Expected original acquisition");
    expect(original.requestHash).toBe(acquireRequestHash(seed.request, true));
    const replay = await reopened.client.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    expect(replay.ticket.id).toBe(original.ticketId);
    expect(
      await reopened.storage.all("SELECT id FROM tickets WHERE consumer_id=?", [
        seed.consumerId,
      ]),
    ).toEqual([{ id: original.ticketId }]);
    expect(
      await reopened.storage.get(
        "SELECT revision FROM foundation_ticket_ledgers WHERE id=?",
        [original.ticketId],
      ),
    ).toEqual({ revision: 1n });
    await expect(
      reopened.client.tickets.end(original.ticketId),
    ).resolves.toMatchObject({
      id: original.ticketId,
      status: "closed",
    });
  } finally {
    await reopened.close();
  }
});

it("reports an accepted application after its response is lost and repeats the original Ticket on withdrawal", async () => {
  const seed = await seedInstallation();
  const session = await openSession(seed);
  try {
    const key = randomUUID();
    let prepared: PreparedConsumerAcquireCommand | undefined;
    const lossy = new HitchletClient(session.origin, {
      auth: { kind: "bearer", token: seed.consumerToken },
      fetch: dropAcceptedWrite("/v1/tickets"),
    });
    const lost = await lossy.tickets
      .acquire(seed.request, {
        idempotencyKey: key,
        onPrepared: async (command): Promise<void> => {
          prepared = command;
        },
      })
      .catch((error: unknown): unknown => error);
    expect(lost).toBeInstanceOf(ComputeClientError);
    expect(lost).toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });
    if (prepared === undefined)
      throw new Error("Prepared command was not captured");
    expect(acquireRequestHash(prepared.request, true)).toBe(
      acquireRequestHash(seed.request, true),
    );

    const lookup = await session.client.tickets.lookupAcquire(prepared);
    expect(lookup).toMatchObject({ outcome: "accepted" });
    if (lookup.outcome !== "accepted") throw new Error("Expected acceptance");
    expect(lookup.ticketId).toMatch(/^[0-9a-f-]{36}$/u);
    const ticket = await session.client.tickets.get(lookup.ticketId);
    expect(ticket.id).toBe(lookup.ticketId);
    expect(ticket.status).toBe("pending");
    expect(ticket.phase).toBe("queued");

    const before = await session.storage.get<{ n: bigint }>(
      "SELECT count(*) AS n FROM tickets WHERE consumer_id=?",
      [seed.consumerId],
    );
    expect(before).toEqual({ n: 1n });
    await expect(
      session.client.tickets.withdrawAcquire(prepared),
    ).resolves.toEqual(lookup);
    const replay = await session.client.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    expect(replay.idempotencyKey).toBe(key);
    expect(replay.ticket.id).toBe(lookup.ticketId);
    expect(
      await session.storage.get(
        "SELECT count(*) AS n FROM tickets WHERE consumer_id=?",
        [seed.consumerId],
      ),
    ).toEqual({ n: 1n });
    expect(
      await session.storage.get(
        "SELECT count(*) AS n FROM allocations WHERE ticket_id=?",
        [lookup.ticketId],
      ),
    ).toEqual({ n: 0n });

    const unauthenticated = await fetch(
      `${session.origin}/v1/ticket-acquisitions/receipt?requestHash=${lookup.requestHash}`,
      { headers: { "idempotency-key": key } },
    );
    expect(unauthenticated.status).toBe(401);
    const document = (await (
      await fetch(`${session.origin}/v1/openapi.json`)
    ).json()) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };
    expect(document.paths).toHaveProperty("/v1/ticket-acquisitions/receipt");
    expect(document.paths).toHaveProperty("/v1/ticket-acquisitions/withdraw");
    expect(document.components.schemas).toHaveProperty("AcquireDecision");
  } finally {
    await session.close();
  }
});

it("seals a persisted return intent before a late application and survives a lost seal response and restart", async () => {
  const seed = await seedInstallation();
  let session = await openSession(seed);
  try {
    const key = randomUUID();
    const prepared = await preparedOnly(session, key);
    await expect(
      session.client.tickets.lookupAcquire(prepared),
    ).resolves.toEqual({
      outcome: "unknown",
      requestHash: acquireRequestHash(seed.request, true),
    });

    const lossy = new HitchletClient(session.origin, {
      auth: { kind: "bearer", token: seed.consumerToken },
      fetch: dropAcceptedWrite("/v1/ticket-acquisitions/withdraw"),
    });
    const lostSeal = await lossy.tickets
      .withdrawAcquire(prepared)
      .catch((error: unknown): unknown => error);
    expect(lostSeal).toMatchObject({ code: "NETWORK_RESULT_UNKNOWN" });

    const closed = await session.client.tickets.lookupAcquire(prepared);
    expect(closed).toMatchObject({
      outcome: "closed",
      reason: "withdrawn",
      ticketId: null,
      requestHash: acquireRequestHash(seed.request, true),
    });
    expect(closed).not.toHaveProperty("cleanup");
    expect(
      await session.storage.get("SELECT count(*) AS n FROM tickets"),
    ).toEqual({ n: 0n });

    await session.close();
    session = await openSession(seed);
    const restarted = await session.client.tickets.lookupAcquire(prepared);
    expect(restarted).toEqual(closed);
    await expect(
      session.client.tickets.withdrawAcquire(prepared),
    ).resolves.toEqual(closed);

    const late = await session.client.tickets
      .acquire(seed.request, { idempotencyKey: key })
      .catch((error: unknown): unknown => error);
    expect(late).toBeInstanceOf(ComputeClientError);
    expect(late).toMatchObject({
      code: "acquire_closed",
      statusCode: 409,
      operationOutcome: "closed",
      details: {
        ticketId: null,
        reason: "withdrawn",
        closedAt: (closed as { closedAt: string }).closedAt,
      },
      recovery: { idempotencyKey: key },
    });
    expect(
      await session.storage.get("SELECT count(*) AS n FROM tickets"),
    ).toEqual({ n: 0n });
    expect(
      await session.storage.get(
        "SELECT count(*) AS n FROM idempotency_keys WHERE consumer_id=? AND route_scope='tickets.acquire' AND idempotency_key=?",
        [seed.consumerId, key],
      ),
    ).toEqual({ n: 1n });

    const changed: PreparedConsumerAcquireCommand = {
      ...prepared,
      request: { ...prepared.request, clientRef: "different-request" },
    };
    await expect(
      session.client.tickets.lookupAcquire(changed),
    ).rejects.toMatchObject({
      code: "idempotency_key_reused",
      statusCode: 409,
      operationOutcome: null,
    });
    await expect(
      session.client.tickets.withdrawAcquire(changed),
    ).rejects.toMatchObject({
      code: "idempotency_key_reused",
      statusCode: 409,
    });
    await expect(
      session.client.tickets.lookupAcquire(prepared),
    ).resolves.toEqual(closed);
  } finally {
    await session.close();
  }
});

it("reports a definite rejection after the original key failed and never re-enters admission", async () => {
  const seed = await seedInstallation();
  const session = await openSession(seed);
  try {
    const limitedRequest: AcquireRequest = {
      ...seed.request,
      resources: { ...seed.request.resources, cpuMillis: 4000 },
    };
    const limitKey = randomUUID();
    const limited = await session.client.tickets
      .acquire(limitedRequest, { idempotencyKey: limitKey })
      .catch((error: unknown): unknown => error);
    expect(limited).toBeInstanceOf(ComputeClientError);
    expect(limited).toMatchObject({
      code: "invalid_request",
      statusCode: 422,
      operationOutcome: "rejected",
      details: {
        field: "resources.cpuMillis",
        reason: "above_maximum",
        requested: 4000,
        limit: 3000,
      },
    });
    const limitedPrepared: PreparedConsumerAcquireCommand = {
      contract: "consumer",
      schemaVersion: 1,
      kind: "acquire",
      idempotencyKey: limitKey,
      request: limitedRequest,
    };
    const limitedDecision = {
      outcome: "rejected",
      requestHash: acquireRequestHash(limitedRequest, true),
      code: "invalid_request",
      admissionLimit: {
        field: "resources.cpuMillis",
        reason: "above_maximum",
        requested: 4000,
        limit: 3000,
      },
    };
    await expect(
      session.client.tickets.lookupAcquire(limitedPrepared),
    ).resolves.toEqual(limitedDecision);
    await expect(
      session.client.tickets.withdrawAcquire(limitedPrepared),
    ).resolves.toEqual(limitedDecision);
    await expect(
      session.client.tickets.acquire(limitedRequest, {
        idempotencyKey: limitKey,
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      operationOutcome: "rejected",
    });

    await session.storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxQueuedTickets',0) WHERE id=?",
      [seed.consumerId],
    );
    const queueKey = randomUUID();
    const queued = await session.client.tickets
      .acquire(seed.request, { idempotencyKey: queueKey })
      .catch((error: unknown): unknown => error);
    expect(queued).toBeInstanceOf(ComputeClientError);
    expect(queued).toMatchObject({
      code: "queue_limit_exceeded",
      statusCode: 429,
      operationOutcome: "rejected",
    });
    const queuePrepared: PreparedConsumerAcquireCommand = {
      contract: "consumer",
      schemaVersion: 1,
      kind: "acquire",
      idempotencyKey: queueKey,
      request: seed.request,
    };
    const queueDecision = {
      outcome: "rejected",
      requestHash: acquireRequestHash(seed.request, true),
      code: "queue_limit_exceeded",
    };
    await expect(
      session.client.tickets.lookupAcquire(queuePrepared),
    ).resolves.toEqual(queueDecision);
    await expect(
      session.client.tickets.withdrawAcquire(queuePrepared),
    ).resolves.toEqual(queueDecision);
    expect(
      await session.storage.get("SELECT count(*) AS n FROM tickets"),
    ).toEqual({ n: 0n });

    await session.storage.run(
      "UPDATE consumers SET quota_json=json_set(quota_json,'$.maxQueuedTickets',10) WHERE id=?",
      [seed.consumerId],
    );
    await expect(
      session.client.tickets.acquire(seed.request, {
        idempotencyKey: queueKey,
      }),
    ).rejects.toMatchObject({ code: "queue_limit_exceeded" });
    expect(
      await session.storage.get("SELECT count(*) AS n FROM tickets"),
    ).toEqual({ n: 0n });
  } finally {
    await session.close();
  }
});

it("isolates the same application key and request between authenticated consumers", async () => {
  const seed = await seedInstallation();
  const session = await openSession(seed);
  try {
    const other = await addConsumer(session.storage, seed);
    const otherClient = new HitchletClient(session.origin, {
      auth: { kind: "bearer", token: other.token },
    });
    const key = randomUUID();
    const prepared: PreparedConsumerAcquireCommand = {
      contract: "consumer",
      schemaVersion: 1,
      kind: "acquire",
      idempotencyKey: key,
      request: seed.request,
    };
    const acceptedA = await session.client.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    await expect(otherClient.tickets.lookupAcquire(prepared)).resolves.toEqual({
      outcome: "unknown",
      requestHash: acquireRequestHash(seed.request, true),
    });
    const acceptedB = await otherClient.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    expect(acceptedB.ticket.id).not.toBe(acceptedA.ticket.id);
    await expect(
      otherClient.tickets.withdrawAcquire(prepared),
    ).resolves.toMatchObject({
      outcome: "accepted",
      ticketId: acceptedB.ticket.id,
    });
    await expect(
      session.client.tickets.lookupAcquire(prepared),
    ).resolves.toMatchObject({
      outcome: "accepted",
      ticketId: acceptedA.ticket.id,
    });

    const sealedKey = randomUUID();
    const sealedPrepared: PreparedConsumerAcquireCommand = {
      ...prepared,
      idempotencyKey: sealedKey,
    };
    await expect(
      otherClient.tickets.withdrawAcquire(sealedPrepared),
    ).resolves.toMatchObject({ outcome: "closed", reason: "withdrawn" });
    await expect(
      session.client.tickets.lookupAcquire(sealedPrepared),
    ).resolves.toEqual({
      outcome: "unknown",
      requestHash: acquireRequestHash(seed.request, true),
    });
    await expect(
      session.client.tickets.withdrawAcquire(sealedPrepared),
    ).resolves.toMatchObject({ outcome: "closed", reason: "withdrawn" });
    await expect(
      otherClient.tickets.lookupAcquire(sealedPrepared),
    ).resolves.toMatchObject({ outcome: "closed", reason: "withdrawn" });

    const changed: PreparedConsumerAcquireCommand = {
      ...prepared,
      request: { ...prepared.request, clientRef: "changed" },
    };
    await expect(
      session.client.tickets.lookupAcquire(changed),
    ).rejects.toMatchObject({ code: "idempotency_key_reused" });
    await expect(
      session.client.tickets.withdrawAcquire(changed),
    ).rejects.toMatchObject({ code: "idempotency_key_reused" });
  } finally {
    await session.close();
  }
});

it("compresses a pruned Ticket's original acquire key and rejects its late replay after restart", async () => {
  const seed = await seedInstallation();
  let session = await openSession(seed);
  try {
    const key = randomUUID();
    const accepted = await session.client.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    const ticketId: string = accepted.ticket.id;
    const prepared: PreparedConsumerAcquireCommand = {
      contract: "consumer",
      schemaVersion: 1,
      kind: "acquire",
      idempotencyKey: key,
      request: seed.request,
    };
    await session.client.tickets.end(ticketId, {
      idempotencyKey: randomUUID(),
    });
    const releasedAtMs: number = Date.now() - 181 * 86_400_000;
    await session.storage.run(
      "UPDATE tickets SET released_at_ms=?,updated_at_ms=? WHERE id=?",
      [releasedAtMs, releasedAtMs, ticketId],
    );
    await session.worker.reconcileExpiries();
    expect((await pruneHistory(session.storage, Date.now())).tickets).toBe(1);
    expect(
      await session.storage.get("SELECT id FROM tickets WHERE id=?", [
        ticketId,
      ]),
    ).toBeUndefined();

    const lookup = await session.client.tickets.lookupAcquire(prepared);
    expect(lookup).toMatchObject({
      outcome: "closed",
      reason: "history_retention",
      ticketId,
      cleanup: {
        cleanupStatus: "not_needed",
        terminalReason: "consumer_cancel",
        allocationIds: [],
        operationIds: [],
      },
    });
    if (lookup.outcome !== "closed") throw new Error("Expected closure");
    expect(Date.parse(lookup.closedAt)).toBeGreaterThanOrEqual(releasedAtMs);
    const late = await session.client.tickets
      .acquire(seed.request, { idempotencyKey: key })
      .catch((error: unknown): unknown => error);
    expect(late).toBeInstanceOf(ComputeClientError);
    expect(late).toMatchObject({
      code: "acquire_closed",
      operationOutcome: "closed",
      details: { ticketId, reason: "history_retention" },
    });
    expect(
      await session.storage.get("SELECT count(*) AS n FROM tickets"),
    ).toEqual({ n: 0n });

    await session.close();
    session = await openSession(seed);
    await expect(
      session.client.tickets.lookupAcquire(prepared),
    ).resolves.toEqual(lookup);
    await expect(
      session.client.tickets.withdrawAcquire(prepared),
    ).resolves.toEqual(lookup);
    await expect(
      session.client.tickets.acquire(seed.request, { idempotencyKey: key }),
    ).rejects.toMatchObject({ code: "acquire_closed" });
    expect(
      await session.storage.get("SELECT count(*) AS n FROM tickets"),
    ).toEqual({ n: 0n });
  } finally {
    await session.close();
  }
});

it("retains the original allocation and operation evidence with a compressed cleanup key", async () => {
  const seed = await seedInstallation();
  const session = await openSession(seed);
  try {
    const key = randomUUID();
    const accepted = await session.client.tickets.acquire(seed.request, {
      idempotencyKey: key,
    });
    const ticketId: string = accepted.ticket.id;
    const prepared: PreparedConsumerAcquireCommand = {
      contract: "consumer",
      schemaVersion: 1,
      kind: "acquire",
      idempotencyKey: key,
      request: seed.request,
    };
    const reserved = await session.tickets.reserveNext();
    expect(reserved?.ticketId).toBe(ticketId);
    await session.worker.reconcile();
    await session.tickets.cancel(ticketId, seed.consumerId);
    await session.worker.reconcile();
    const releasedAtMs: number = Date.now() - 181 * 86_400_000;
    await session.storage.run(
      "UPDATE tickets SET released_at_ms=?,updated_at_ms=? WHERE id=?",
      [releasedAtMs, releasedAtMs, ticketId],
    );
    await session.worker.reconcileExpiries();
    await session.storage.run(
      "UPDATE managed_resources SET observed_state='absent' WHERE allocation_id IN(SELECT id FROM allocations WHERE ticket_id=?)",
      [ticketId],
    );
    const allocation = await session.storage.get<{ id: string }>(
      "SELECT id FROM allocations WHERE ticket_id=?",
      [ticketId],
    );
    if (allocation === undefined)
      throw new Error("Fixture lost its allocation");
    expect((await pruneHistory(session.storage, Date.now())).tickets).toBe(1);
    const lookup = await session.client.tickets.lookupAcquire(prepared);
    expect(lookup).toMatchObject({
      outcome: "closed",
      reason: "history_retention",
      ticketId,
      cleanup: {
        cleanupStatus: "complete",
        terminalReason: "consumer_cancel",
      },
    });
    if (lookup.outcome !== "closed" || lookup.cleanup === undefined)
      throw new Error("Expected cleanup evidence");
    expect(lookup.cleanup.allocationIds).toContain(allocation.id);
    expect(lookup.cleanup.operationIds.length).toBeGreaterThan(0);
    const operations = await session.storage.all<{ id: string }>(
      "SELECT id FROM operations WHERE allocation_id=? ORDER BY id",
      [allocation.id],
    );
    expect(lookup.cleanup.operationIds).toEqual(
      expect.arrayContaining(operations.map((operation) => operation.id)),
    );
  } finally {
    await session.close();
  }
});
