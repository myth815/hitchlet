import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  AcquireClosedFactsSchema,
  AcquireDecisionSchema,
  AcquireRequestSchema,
  PreparedConsumerAcquireCommandSchema,
  acquireRequestHash,
} from "../src/index.js";

const imageVersionId = "20000000-0000-4000-8000-000000000002";
const networkProfileId = "30000000-0000-4000-8000-000000000001";
const ticketId = "60000000-0000-4000-8000-000000000001";
const requestHash = "a".repeat(64);
const releasedAt = "2026-01-01T00:00:00.000Z";

/**
 * Reimplements the pre-existing admission hash algorithm to prove digest compatibility.
 * @param request - Normalized request as the previous admission module hashed it.
 * @param automaticLease - Whether automatic lease defaults were enabled.
 * @returns The legacy fingerprint.
 */
function legacyHash(request: unknown, automaticLease: boolean): string {
  return createHash("sha256")
    .update(
      legacyStable(automaticLease ? { request, automaticLease } : request),
    )
    .digest("hex");
}

/**
 * Canonical JSON text used by the previous admission module.
 * @param value - JSON value to encode.
 * @returns Stable JSON text.
 */
function legacyStable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(legacyStable).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${legacyStable(record[key])}`)
      .join(",")}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined)
    throw new Error("Value is not JSON serializable");
  return serialized;
}

/**
 * Builds a valid normalized consumer acquisition request.
 * @param clientRef - Optional client reference controlling serialized length.
 * @returns Parsed request.
 */
function request(
  clientRef?: string,
): ReturnType<typeof AcquireRequestSchema.parse> {
  return AcquireRequestSchema.parse({
    image: { versionId: imageVersionId },
    resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
    networkProfileId,
    ...(clientRef === undefined ? {} : { clientRef }),
  });
}

it("matches the existing admission fingerprint for consumer and legacy lease modes", () => {
  for (const clientRef of [undefined, "", "x".repeat(70), "长".repeat(200)]) {
    const value = request(clientRef);
    const parsed = JSON.parse(JSON.stringify(value)) as unknown;
    expect(acquireRequestHash(value, true)).toBe(legacyHash(value, true));
    expect(acquireRequestHash(parsed as never, true)).toBe(
      legacyHash(value, true),
    );
    expect(acquireRequestHash(value, false)).toBe(legacyHash(value, false));
  }
  const prepared = PreparedConsumerAcquireCommandSchema.parse({
    contract: "consumer",
    schemaVersion: 1,
    kind: "acquire",
    idempotencyKey: "line-1:acquire",
    request: request(),
  });
  expect(acquireRequestHash(prepared.request, true)).toBe(
    legacyHash(request(), true),
  );
  expect(acquireRequestHash(prepared.request, true)).toMatch(/^[a-f0-9]{64}$/);
});

it("normalizes the request before computing its canonical digest", () => {
  expect(
    acquireRequestHash(
      {
        image: { versionId: imageVersionId },
        resources: { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 },
        networkProfileId,
      },
      true,
    ),
  ).toBe(acquireRequestHash(request(), true));
  expect(() =>
    acquireRequestHash({ image: { versionId: imageVersionId } } as never, true),
  ).toThrow();
});

it("accepts each bounded acquisition decision and rejects inconsistent shapes", () => {
  const accepted = AcquireDecisionSchema.parse({
    outcome: "accepted",
    requestHash,
    ticketId,
  });
  expect(accepted).toEqual({ outcome: "accepted", requestHash, ticketId });
  expect(
    AcquireDecisionSchema.parse({
      outcome: "rejected",
      requestHash,
      code: "queue_limit_exceeded",
    }),
  ).toMatchObject({ outcome: "rejected", code: "queue_limit_exceeded" });
  expect(
    AcquireDecisionSchema.parse({
      outcome: "closed",
      requestHash,
      reason: "withdrawn",
      ticketId: null,
      closedAt: releasedAt,
    }),
  ).toMatchObject({ outcome: "closed", reason: "withdrawn", ticketId: null });
  expect(
    AcquireDecisionSchema.parse({
      outcome: "closed",
      requestHash,
      reason: "history_retention",
      ticketId,
      closedAt: releasedAt,
      cleanup: {
        releasedAt,
        cleanupStatus: "complete",
        terminalReason: "consumer_cancel",
        allocationIds: ["a0000000-0000-4000-8000-000000000001"],
        operationIds: ["b0000000-0000-4000-8000-000000000001"],
      },
    }),
  ).toMatchObject({ outcome: "closed", reason: "history_retention", ticketId });
  expect(
    AcquireDecisionSchema.parse({ outcome: "unknown", requestHash }),
  ).toEqual({ outcome: "unknown", requestHash });

  expect(() =>
    AcquireDecisionSchema.parse({ outcome: "accepted", requestHash }),
  ).toThrow();
  expect(() =>
    AcquireDecisionSchema.parse({
      outcome: "accepted",
      requestHash,
      ticketId,
      extra: true,
    }),
  ).toThrow();
  expect(() =>
    AcquireDecisionSchema.parse({
      outcome: "closed",
      requestHash,
      reason: "expired",
      ticketId: null,
      closedAt: releasedAt,
    }),
  ).toThrow();
  expect(() =>
    AcquireDecisionSchema.parse({ outcome: "unknown", requestHash: "short" }),
  ).toThrow();
  expect(() =>
    AcquireClosedFactsSchema.parse({
      ticketId: null,
      reason: "history_retention",
      closedAt: releasedAt,
    }),
  ).not.toThrow();
});
