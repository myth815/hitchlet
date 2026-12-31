import { randomUUID as id } from "node:crypto";
import { expect, it } from "vitest";
import { VmRetainedContentSessions } from "../src/vm-retained-content-sessions.js";
import { RetainedMountCleanupUnconfirmed } from "../src/tart-retained-readonly.js";
import {
  vmRetainedContentChunkBytes,
  type VmRetainedContentSelection,
} from "@hitchlet/contracts/internal";
const selection = (): VmRetainedContentSelection => {
  const allocationId = id();
  return {
    readId: id(),
    identity: {
      installationId: id(),
      runtimeIdentityId: id(),
      connectionRevisionId: id(),
      allocationId,
      generation: 1,
      operationId: id(),
      controlVersion: 2,
      purpose: "tenant",
    },
    saveFence: {
      operationId: id(),
      ticketId: id(),
      leaseId: id(),
      allocationId,
      generation: 1,
      controlVersion: 2,
    },
    replicaId: id(),
    locationRef: "tart-local:fixture",
    stopPointId: id(),
    evidenceId: id(),
    slot: { kind: "workspace", slotId: id() },
  };
};
it("VM private pipe chunks are bounded, original selection exact, natural end and cancellation await cleanup", async () => {
  const selected = selection(),
    data = Buffer.alloc(vmRetainedContentChunkBytes + 7, 42);
  let closes = 0;
  const sessions = new VmRetainedContentSessions(async (original, signal) => {
    expect(original).toEqual(selected);
    expect(signal.aborted).toBe(false);
    return {
      chunks: (async function* () {
        yield data;
      })(),
      async close() {
        closes++;
      },
    };
  });
  expect(
    (await sessions.exchange({ kind: "open", selection: selected })).status,
  ).toBe(200);
  expect(
    (await sessions.exchange({ kind: "open", selection: selected })).status,
  ).toBe(409);
  const first = await sessions.exchange({
      kind: "read",
      readId: selected.readId,
    }),
    next = await sessions.exchange({ kind: "read", readId: selected.readId });
  expect(
    Buffer.from((first.body as { data: string }).data, "base64").length,
  ).toBe(vmRetainedContentChunkBytes);
  expect(
    Buffer.from((next.body as { data: string }).data, "base64").length,
  ).toBe(7);
  expect(
    (await sessions.exchange({ kind: "read", readId: selected.readId })).body,
  ).toEqual({ done: true });
  expect(closes).toBe(1);
  expect(
    (await sessions.exchange({ kind: "close", readId: selected.readId }))
      .status,
  ).toBe(200);
  expect(closes).toBe(1);
  const another = new VmRetainedContentSessions(async () => ({
    chunks: (async function* () {
      yield data;
    })(),
    async close() {
      closes++;
    },
  }));
  expect(
    (await another.exchange({ kind: "open", selection: selected })).status,
  ).toBe(200);
  expect(
    (await another.exchange({ kind: "close", readId: selected.readId })).body,
  ).toEqual({ closed: true });
  expect(closes).toBe(2);
});
it("unconfirmed native mount close never becomes a successful absent acknowledgement", async () => {
  const selected = selection();
  let attempts = 0;
  const sessions = new VmRetainedContentSessions(async () => {
    throw new RetainedMountCleanupUnconfirmed(async () => {
      if (++attempts === 1) throw Error("hold");
    }, Error("fixture_cleanup"));
  });
  expect(
    (await sessions.exchange({ kind: "open", selection: selected })).status,
  ).toBe(409);
  expect(
    (await sessions.exchange({ kind: "close", readId: selected.readId }))
      .status,
  ).toBe(409);
  expect(
    (await sessions.exchange({ kind: "close", readId: selected.readId }))
      .status,
  ).toBe(200);
  expect(attempts).toBe(2);
});
it("scoped metadata explicitly travels with original authority and bounded raw chunks", async () => {
  const selected = selection(),
    query = {
      kind: "file" as const,
      path: "payload",
      range: { start: 100, endInclusive: 102 },
    };
  const metadata = {
    kind: "file" as const,
    metadata: {
      fileName: "payload",
      contentType: "application/octet-stream" as const,
      acceptRanges: true,
      contentLength: 3,
      contentRange: { start: 100, endInclusive: 102, totalBytes: 120 },
    },
  };
  let closes = 0;
  const sessions = new VmRetainedContentSessions(
    async (original, _signal, scope) => {
      expect(original).toEqual(selected);
      expect(scope).toEqual(query);
      return {
        metadata,
        chunks: (async function* () {
          yield Buffer.from("abc");
        })(),
        async close() {
          closes++;
        },
      };
    },
  );
  expect(
    await sessions.exchange({ kind: "open", selection: selected, query }),
  ).toEqual({ status: 200, body: { readId: selected.readId, metadata } });
  expect(
    (await sessions.exchange({ kind: "read", readId: selected.readId })).body,
  ).toEqual({ done: false, data: "YWJj" });
  expect(
    (await sessions.exchange({ kind: "read", readId: selected.readId })).body,
  ).toEqual({ done: true });
  expect(closes).toBe(1);
});
