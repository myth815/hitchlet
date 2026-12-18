import { expect, it } from "vitest";
import { acquireRequestHash, type AcquireRequest } from "@hitchlet/contracts";
import {
  AcquireClosedError,
  AcquireRejectedError,
  type AdmissionLimit,
} from "@hitchlet/contracts/application-errors";
import {
  RequestAdmission,
  type AcquireReceipt,
  type AdmissionCandidate,
  type AdmissionCommitOutcome,
  type PreparedAdmission,
  type RequestAdmissionPort,
} from "../src/admission/index.js";

const consumerA = "10000000-0000-4000-8000-000000000001";
const consumerB = "10000000-0000-4000-8000-000000000002";
const request: AcquireRequest = {
  image: { versionId: "20000000-0000-4000-8000-000000000002" },
  resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
  networkProfileId: "30000000-0000-4000-8000-000000000001",
};
const consumerHash: string = acquireRequestHash(request, true);
const ticketId = "60000000-0000-4000-8000-000000000001";

const prepared: PreparedAdmission = {
  contract: {
    image: { versionId: "20000000-0000-4000-8000-000000000002" },
    networkProfileId: request.networkProfileId,
    resources: {
      request: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
      limit: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
      scratchEnforcement: "best_effort",
      isolation: "shared_kernel",
      accelerators: [],
    },
    kind: "container",
    allowedArchitectures: ["amd64"],
    allowedProviders: ["docker"],
    locality: "local_only",
    siteIds: [],
    requiredLabels: {},
    requiredCapabilities: [],
    storage: [],
    access: { protocol: "ssh" },
    lease: {
      requestedSeconds: 900,
      maximumLifetimeSeconds: 7_200,
      queueTimeoutSeconds: 600,
      provisioningTimeoutSeconds: 300,
      expiryPolicyId: "70000000-0000-4000-8000-000000000001",
      maximumTtlSeconds: 3_600,
    },
    labels: {},
  },
  versionId: "20000000-0000-4000-8000-000000000002",
  networkRevisionId: "30000000-0000-4000-8000-000000000002",
  frozen: {},
  observedAtMs: 1_700_000_000_000,
  commitFacts: {
    consumerId: consumerA,
    consumerVersion: 1,
    maxQueued: 3,
    quotaSnapshot: {},
    networkProfileId: "30000000-0000-4000-8000-000000000001",
    denyRevisionId: "70000000-0000-4000-8000-000000000002",
    storageGrants: [],
  },
};

/** Observed side effects across the fake admission authority. */
interface AdmissionCalls {
  prepares: number;
  candidates: number;
  commits: number;
  rejections: number;
  withdrawals: number;
}

/** Fake receipt authority with the same consumer/key scoping as SQLite. */
interface AdmissionFixture {
  readonly port: RequestAdmissionPort;
  readonly receipts: Map<string, AcquireReceipt>;
  readonly calls: AdmissionCalls;
  readonly now: { value: number };
  readonly created: string[];
}

/**
 * Builds a consumer/key scoped receipt fixture.
 * @returns The port, durable receipts and observed calls.
 */
function createPort(): AdmissionFixture {
  const receipts: Map<string, AcquireReceipt> = new Map<
    string,
    AcquireReceipt
  >();
  const created: string[] = [];
  const calls: AdmissionCalls = {
    prepares: 0,
    candidates: 0,
    commits: 0,
    rejections: 0,
    withdrawals: 0,
  };
  const now = { value: 1_700_000_001_000 };
  let nextTicket = 0;
  const receiptKey = (consumerId: string, key: string): string =>
    `${consumerId}\u0000${key}`;
  const port: RequestAdmissionPort = {
    now: (): number => now.value,
    id: (): string =>
      `60000000-0000-4000-8000-${String(++nextTicket).padStart(12, "0")}`,
    prepare: async (): Promise<PreparedAdmission> => {
      calls.prepares++;
      return prepared;
    },
    receipt: async (
      consumerId: string,
      key: string,
    ): Promise<AcquireReceipt | undefined> =>
      receipts.get(receiptKey(consumerId, key)),
    reject: async (
      consumerId: string,
      key: string,
      requestHash: string,
      code: string,
      _now: number,
      admissionLimit?: AdmissionLimit,
    ): Promise<AcquireReceipt> => {
      calls.rejections++;
      const keyId = receiptKey(consumerId, key);
      const existing = receipts.get(keyId);
      if (existing) return existing;
      const receipt: AcquireReceipt = {
        requestHash,
        ticketId: null,
        rejectedCode: code,
        ...(admissionLimit === undefined ? {} : { admissionLimit }),
      };
      receipts.set(keyId, receipt);
      return receipt;
    },
    withdrawAcquire: async (
      consumerId: string,
      key: string,
      requestHash: string,
      at: number,
    ): Promise<AcquireReceipt> => {
      calls.withdrawals++;
      const keyId = receiptKey(consumerId, key);
      const existing = receipts.get(keyId);
      if (existing) return existing;
      const receipt: AcquireReceipt = {
        requestHash,
        ticketId: null,
        closed: { reason: "withdrawn", closedAtMs: at, ticketId: null },
      };
      receipts.set(keyId, receipt);
      return receipt;
    },
    candidates: async (): Promise<readonly AdmissionCandidate[]> => {
      calls.candidates++;
      return [
        {
          nodeId: "40000000-0000-4000-8000-000000000001",
          decision: {
            matches: true,
            environmentMatches: true,
            reasonCodes: [],
          },
        },
      ];
    },
    commit: async ({ command }): Promise<AdmissionCommitOutcome> => {
      calls.commits++;
      const keyId = receiptKey(command.receiptOwnerId, command.key);
      const existing = receipts.get(keyId);
      if (existing) return { kind: "receipt", receipt: existing };
      receipts.set(keyId, {
        requestHash: command.requestHash,
        ticketId: command.issued.ticketId,
      });
      created.push(command.issued.ticketId);
      return { kind: "created", ticketId: command.issued.ticketId };
    },
    queued: (): void => undefined,
  };
  return { port, receipts, calls, now, created };
}

/**
 * Awaits a rejection and returns the closed-key error for field assertions.
 * @param operation - Application call expected to fail with a closure.
 * @returns The typed closed error.
 */
async function closedError(
  operation: Promise<unknown>,
): Promise<AcquireClosedError> {
  try {
    await operation;
  } catch (error: unknown) {
    if (error instanceof AcquireClosedError) return error;
    throw error;
  }
  throw new Error("Expected an AcquireClosedError");
}

it("lookup returns unknown only when the authenticated consumer has no receipt", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  await expect(
    admission.lookupAcquire(consumerA, "absent-key", consumerHash),
  ).resolves.toEqual({ outcome: "unknown", requestHash: consumerHash });
  expect(fixture.calls).toEqual({
    prepares: 0,
    candidates: 0,
    commits: 0,
    rejections: 0,
    withdrawals: 0,
  });
  await expect(
    admission.lookupAcquire(consumerA, "", consumerHash),
  ).rejects.toThrow("Invalid idempotency key");
  await expect(
    admission.lookupAcquire(consumerA, "absent-key", "not-a-digest"),
  ).rejects.toThrow("Invalid request hash");
  await expect(
    admission.lookupAcquire(consumerA, "delegated:key", consumerHash),
  ).rejects.toThrow("Invalid idempotency key");
});

it("lookup reports accepted, rejected and closed receipts without changing state", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const accepted = await admission.acquire(consumerA, "accepted-key", request, {
    automaticLease: true,
  });
  const afterAcquire = { ...fixture.calls };
  await expect(
    admission.lookupAcquire(consumerA, "accepted-key", consumerHash),
  ).resolves.toEqual({
    outcome: "accepted",
    requestHash: consumerHash,
    ticketId: accepted.ticketId,
  });
  expect(fixture.calls).toEqual(afterAcquire);

  const limit: AdmissionLimit = {
    field: "lease.requestedSeconds",
    reason: "above_maximum",
    requested: 900,
    limit: 600,
  };
  fixture.receipts.set(`${consumerA}\u0000rejected-key`, {
    requestHash: consumerHash,
    ticketId: null,
    rejectedCode: "invalid_request",
    admissionLimit: limit,
  });
  await expect(
    admission.lookupAcquire(consumerA, "rejected-key", consumerHash),
  ).resolves.toEqual({
    outcome: "rejected",
    requestHash: consumerHash,
    code: "invalid_request",
    admissionLimit: limit,
  });

  const closedAtMs = 1_700_000_000_123;
  const releasedAtMs = 1_699_999_000_456;
  fixture.receipts.set(`${consumerA}\u0000pruned-key`, {
    requestHash: consumerHash,
    ticketId: null,
    closed: {
      reason: "history_retention",
      closedAtMs,
      ticketId: "60000000-0000-4000-8000-0000000000aa",
      cleanup: {
        releasedAtMs,
        cleanupStatus: "complete",
        terminalReason: "consumer_cancel",
        allocationIds: ["a0000000-0000-4000-8000-000000000001"],
        operationIds: ["b0000000-0000-4000-8000-000000000001"],
      },
    },
  });
  await expect(
    admission.lookupAcquire(consumerA, "pruned-key", consumerHash),
  ).resolves.toEqual({
    outcome: "closed",
    requestHash: consumerHash,
    reason: "history_retention",
    ticketId: "60000000-0000-4000-8000-0000000000aa",
    closedAt: new Date(closedAtMs).toISOString(),
    cleanup: {
      releasedAt: new Date(releasedAtMs).toISOString(),
      cleanupStatus: "complete",
      terminalReason: "consumer_cancel",
      allocationIds: ["a0000000-0000-4000-8000-000000000001"],
      operationIds: ["b0000000-0000-4000-8000-000000000001"],
    },
  });
  expect(fixture.calls).toEqual(afterAcquire);
});

it("rejects a changed request for the same key on lookup and withdrawal", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const accepted = await admission.acquire(consumerA, "same-key", request, {
    automaticLease: true,
  });
  const changed: AcquireRequest = {
    ...request,
    clientRef: "different-request",
  };
  await expect(
    admission.lookupAcquire(
      consumerA,
      "same-key",
      acquireRequestHash(changed, true),
    ),
  ).rejects.toMatchObject({ code: "idempotency_key_reused" });
  await expect(
    admission.withdrawAcquire(consumerA, "same-key", changed),
  ).rejects.toMatchObject({ code: "idempotency_key_reused" });
  await expect(
    admission.lookupAcquire(consumerA, "same-key", consumerHash),
  ).resolves.toEqual({
    outcome: "accepted",
    requestHash: consumerHash,
    ticketId: accepted.ticketId,
  });
  expect(fixture.calls.withdrawals).toBe(0);
});

it("withdraw seals an undecided key once and turns a late application into a definite closure", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  await expect(
    admission.lookupAcquire(consumerA, "withdrawn-key", consumerHash),
  ).resolves.toEqual({ outcome: "unknown", requestHash: consumerHash });

  const closed = {
    outcome: "closed",
    requestHash: consumerHash,
    reason: "withdrawn",
    ticketId: null,
    closedAt: new Date(fixture.now.value).toISOString(),
  };
  await expect(
    admission.withdrawAcquire(consumerA, "withdrawn-key", request),
  ).resolves.toEqual(closed);
  await expect(
    admission.withdrawAcquire(consumerA, "withdrawn-key", request),
  ).resolves.toEqual(closed);
  expect(fixture.calls.withdrawals).toBe(1);
  await expect(
    admission.lookupAcquire(consumerA, "withdrawn-key", consumerHash),
  ).resolves.toEqual(closed);

  const commitsBefore = fixture.calls.commits;
  const preparesBefore = fixture.calls.prepares;
  const closedErrorInstance = await closedError(
    admission.acquire(consumerA, "withdrawn-key", request, {
      automaticLease: true,
    }),
  );
  expect(closedErrorInstance).toMatchObject({
    code: "acquire_closed",
    operationOutcome: "closed",
    closed: {
      reason: "withdrawn",
      ticketId: null,
      closedAt: closed.closedAt,
    },
  });
  expect(fixture.calls.commits).toBe(commitsBefore);
  expect(fixture.calls.prepares).toBe(preparesBefore);
  expect(fixture.created).toEqual([]);
  await expect(
    admission.acquire(
      consumerA,
      "withdrawn-key",
      { ...request, clientRef: "changed" },
      {
        automaticLease: true,
      },
    ),
  ).rejects.toMatchObject({ code: "idempotency_key_reused" });
});

it("withdraw returns an existing accepted, rejected or closed receipt unchanged", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const accepted = await admission.acquire(consumerA, "accepted-key", request, {
    automaticLease: true,
  });
  await expect(
    admission.withdrawAcquire(consumerA, "accepted-key", request),
  ).resolves.toEqual({
    outcome: "accepted",
    requestHash: consumerHash,
    ticketId: accepted.ticketId,
  });
  expect(fixture.calls.withdrawals).toBe(0);

  const limit: AdmissionLimit = {
    field: "resources.cpuMillis",
    reason: "above_maximum",
    requested: 4_000,
    limit: 2_000,
  };
  fixture.receipts.set(`${consumerA}\u0000rejected-key`, {
    requestHash: consumerHash,
    ticketId: null,
    rejectedCode: "invalid_request",
    admissionLimit: limit,
  });
  await expect(
    admission.withdrawAcquire(consumerA, "rejected-key", request),
  ).resolves.toEqual({
    outcome: "rejected",
    requestHash: consumerHash,
    code: "invalid_request",
    admissionLimit: limit,
  });
  expect(fixture.calls.withdrawals).toBe(0);

  const closed: AcquireReceipt = {
    requestHash: consumerHash,
    ticketId: null,
    closed: {
      reason: "history_retention",
      closedAtMs: 1_700_000_000_123,
      ticketId: "60000000-0000-4000-8000-0000000000bb",
      cleanup: {
        releasedAtMs: 1_699_999_000_456,
        cleanupStatus: "not_needed",
        terminalReason: null,
        allocationIds: [],
        operationIds: [],
      },
    },
  };
  fixture.receipts.set(`${consumerA}\u0000closed-key`, closed);
  await expect(
    admission.withdrawAcquire(consumerA, "closed-key", request),
  ).resolves.toMatchObject({
    outcome: "closed",
    reason: "history_retention",
    ticketId: "60000000-0000-4000-8000-0000000000bb",
    cleanup: { cleanupStatus: "not_needed", terminalReason: null },
  });
  expect(fixture.calls.withdrawals).toBe(0);
});

it("withdraw wins a race after the first receipt read so the late commit creates nothing", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const originalPrepare = fixture.port.prepare;
  fixture.port.prepare = async (): Promise<PreparedAdmission> => {
    await admission.withdrawAcquire(consumerA, "raced-key", request);
    return originalPrepare(consumerA, request);
  };
  const racedError = await closedError(
    admission.acquire(consumerA, "raced-key", request, {
      automaticLease: true,
    }),
  );
  expect(racedError.closed).toMatchObject({
    reason: "withdrawn",
    ticketId: null,
  });
  expect(fixture.calls.commits).toBe(1);
  expect(fixture.created).toEqual([]);
  await expect(
    admission.lookupAcquire(consumerA, "raced-key", consumerHash),
  ).resolves.toMatchObject({
    outcome: "closed",
    reason: "withdrawn",
    ticketId: null,
  });
});

it("uses the shared consumer automatic-lease fingerprint for lookup and withdrawal", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const legacyHash: string = acquireRequestHash(request, false);
  const accepted = await admission.acquire(consumerA, "auto-key", request, {
    automaticLease: true,
  });
  expect(legacyHash).not.toBe(consumerHash);
  await expect(
    admission.lookupAcquire(consumerA, "auto-key", legacyHash),
  ).rejects.toMatchObject({ code: "idempotency_key_reused" });
  await expect(
    admission.lookupAcquire(consumerA, "auto-key", consumerHash),
  ).resolves.toEqual({
    outcome: "accepted",
    requestHash: consumerHash,
    ticketId: accepted.ticketId,
  });
  await expect(
    admission.withdrawAcquire(consumerA, "auto-key", request),
  ).resolves.toMatchObject({
    outcome: "accepted",
    ticketId: accepted.ticketId,
  });

  const legacy = await admission.acquire(consumerA, "legacy-key", request);
  await expect(
    admission.lookupAcquire(consumerA, "legacy-key", consumerHash),
  ).rejects.toMatchObject({ code: "idempotency_key_reused" });
  await expect(
    admission.lookupAcquire(consumerA, "legacy-key", legacyHash),
  ).resolves.toEqual({
    outcome: "accepted",
    requestHash: legacyHash,
    ticketId: legacy.ticketId,
  });
});

it("isolates the same key and request between authenticated consumers", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const acceptedA = await admission.acquire(consumerA, "shared-key", request, {
    automaticLease: true,
  });
  await expect(
    admission.lookupAcquire(consumerB, "shared-key", consumerHash),
  ).resolves.toEqual({ outcome: "unknown", requestHash: consumerHash });

  const acceptedB = await admission.acquire(consumerB, "shared-key", request, {
    automaticLease: true,
  });
  expect(acceptedB.ticketId).not.toBe(acceptedA.ticketId);
  await expect(
    admission.withdrawAcquire(consumerB, "shared-key", request),
  ).resolves.toMatchObject({
    outcome: "accepted",
    ticketId: acceptedB.ticketId,
  });
  await expect(
    admission.lookupAcquire(consumerA, "shared-key", consumerHash),
  ).resolves.toMatchObject({
    outcome: "accepted",
    ticketId: acceptedA.ticketId,
  });
  await expect(
    admission.withdrawAcquire(consumerA, "shared-key", request),
  ).resolves.toMatchObject({
    outcome: "accepted",
    ticketId: acceptedA.ticketId,
  });

  await expect(
    admission.withdrawAcquire(consumerB, "sealed-only-by-b", request),
  ).resolves.toMatchObject({
    outcome: "closed",
    reason: "withdrawn",
    ticketId: null,
  });
  await expect(
    admission.lookupAcquire(consumerA, "sealed-only-by-b", consumerHash),
  ).resolves.toEqual({ outcome: "unknown", requestHash: consumerHash });
  await expect(
    admission.withdrawAcquire(consumerA, "sealed-only-by-b", request),
  ).resolves.toMatchObject({ outcome: "closed", reason: "withdrawn" });
});

it("does not turn an unreadable receipt store into an unknown decision", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  const failure = new Error("storage unavailable");
  fixture.port.receipt = async (): Promise<undefined> => {
    throw failure;
  };
  await expect(
    admission.lookupAcquire(consumerA, "unreadable-key", consumerHash),
  ).rejects.toBe(failure);
  await expect(
    admission.withdrawAcquire(consumerA, "unreadable-key", request),
  ).rejects.toBe(failure);
  expect(fixture.calls.withdrawals).toBe(0);
});

it("replays a rejected receipt as the original rejection and never re-enters admission", async () => {
  const fixture = createPort();
  const admission = new RequestAdmission(fixture.port);
  fixture.receipts.set(`${consumerA}\u0000rejected-key`, {
    requestHash: consumerHash,
    ticketId: null,
    rejectedCode: "queue_limit_exceeded",
  });
  const rejected = await admission
    .acquire(consumerA, "rejected-key", request, { automaticLease: true })
    .catch((error: unknown): unknown => error);
  expect(rejected).toBeInstanceOf(AcquireRejectedError);
  expect(rejected).toMatchObject({
    code: "queue_limit_exceeded",
    operationOutcome: "rejected",
  });
  await expect(
    admission.lookupAcquire(consumerA, "rejected-key", consumerHash),
  ).resolves.toEqual({
    outcome: "rejected",
    requestHash: consumerHash,
    code: "queue_limit_exceeded",
  });
});
