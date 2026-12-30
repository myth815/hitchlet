import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { canonicalJson } from "../src/internal.js";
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

/** Computes a reference digest using Node's SHA-256 for the normalized admission input. */
function referenceDigest(request: unknown, automaticLease: boolean): string {
  const input = automaticLease ? { request, automaticLease } : request;
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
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

it("distinguishes automatic and explicit lease admission using canonical SHA-256 fingerprints", () => {
  for (const clientRef of [undefined, "", "x".repeat(70), "长".repeat(200)]) {
    const value = request(clientRef);
    const parsed = JSON.parse(JSON.stringify(value)) as unknown;
    expect(acquireRequestHash(value, true)).toBe(referenceDigest(value, true));
    expect(acquireRequestHash(parsed as never, true)).toBe(
      referenceDigest(value, true),
    );
    expect(acquireRequestHash(value, false)).toBe(
      referenceDigest(value, false),
    );
  }
  const prepared = PreparedConsumerAcquireCommandSchema.parse({
    contract: "consumer",
    schemaVersion: 1,
    kind: "acquire",
    idempotencyKey: "line-1:acquire",
    request: request(),
  });
  expect(acquireRequestHash(prepared.request, true)).toBe(
    referenceDigest(request(), true),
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

it("preserves profile and project independently in both acquisition shapes", () => {
  const environment = { environment: { mode: "requirements", os: "linux" } };
  const network = { mode: "join", networkId: ticketId };
  for (const input of [request(), environment]) {
    const body = { ...input, networkProfileId, network };
    const parsed = AcquireRequestSchema.parse(body);
    expect(parsed).toEqual(body);
    const hash = acquireRequestHash(parsed, true);
    for (const alternative of [
      { ...body, networkProfileId: imageVersionId },
      { ...body, network: { ...network, networkId: imageVersionId } },
    ]) {
      expect(
        acquireRequestHash(AcquireRequestSchema.parse(alternative), true),
      ).not.toEqual(hash);
    }
  }
  for (const legacy of [
    environment,
    { ...environment, network },
    { ...environment, network: { profileId: networkProfileId } },
  ]) {
    expect(AcquireRequestSchema.parse(legacy)).toEqual(legacy);
  }
  for (const rejected of [
    {
      ...environment,
      networkProfileId,
      network: { profileId: networkProfileId },
    },
    { ...environment, network: { ...network, profileId: networkProfileId } },
    { ...request(), network: { profileId: networkProfileId } },
  ])
    expect(AcquireRequestSchema.safeParse(rejected).success).toBe(false);
});
