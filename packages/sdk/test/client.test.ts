import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputeClientError,
  HitchletClient as PublicHitchletClient,
} from "../src/index.js";
import { LegacyFixtureClient as HitchletClient } from "./fixtures/legacy-client.js";
import { acquireRequestHash } from "@hitchlet/contracts";
import type {
  PreparedConsumerAcquireCommand,
  PreparedTicketCommand,
} from "@hitchlet/contracts/public";

const ids = {
  consumer: "00000000-0000-4000-8000-000000000001",
  image: "00000000-0000-4000-8000-000000000002",
  network: "00000000-0000-4000-8000-000000000003",
  machine: "00000000-0000-4000-8000-000000000004",
  node: "00000000-0000-4000-8000-000000000005",
  ticket: "00000000-0000-4000-8000-000000000006",
  lease: "00000000-0000-4000-8000-000000000007",
  renewal: "00000000-0000-4000-8000-000000000008",
  artifact: "00000000-0000-4000-8000-000000000009",
};
it("uses the normal write credential and command key when an owner configures monitoring", async () => {
  const settings = { enabled: true, intervalSeconds: 2, retentionDays: 7 };
  const confirmation = {
    ...settings,
    available: true,
    state: "starting",
    latestAtMs: null,
    cpuLimitMillis: 500,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify(confirmation), { status: 200 }),
    );
  const tenant = new PublicHitchletClient("https://hitchlet.example", {
    auth: { kind: "cookie", csrfToken: () => "tenant-csrf" },
    fetch: fetcher,
  });
  await expect(
    tenant.leaseMonitoring.configure(ids.ticket, settings),
  ).resolves.toEqual(confirmation);
  const [address, request] = fetcher.mock.calls[0]!;
  expect(String(address)).toBe(
    `https://hitchlet.example/v1/tickets/${ids.ticket}/monitoring`,
  );
  expect(request?.method).toBe("PUT");
  expect(request?.credentials).toBe("include");
  expect(request?.body).toBe(JSON.stringify(settings));
  const headers = new Headers(request?.headers);
  expect(headers.get("idempotency-key")).toBeTruthy();
  expect(headers.get("x-csrf-token")).toBe("tenant-csrf");
});

it("configures a native Profile with a command key and the administrator's CSRF credential", async () => {
  const confirmation = {
    available: true,
    enabled: false,
    intervalSeconds: 5,
    release: null,
    latestAtMs: null,
    processId: null,
    failure: null,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(confirmation)));
  const admin = new PublicHitchletClient("https://hitchlet.example", {
    auth: { kind: "cookie", csrfToken: () => "admin-csrf" },
    fetch: fetcher,
  });
  await expect(
    admin.systemProfiles.configure("engine", ids.node, { enabled: false }),
  ).resolves.toEqual(confirmation);
  const [address, request] = fetcher.mock.calls[0]!;
  expect(String(address)).toBe(
    "https://hitchlet.example/v1/admin/system-profiles/engine/" + ids.node,
  );
  expect(request?.method).toBe("PUT");
  const headers = new Headers(request?.headers);
  expect(headers.get("idempotency-key")).toBeTruthy();
  expect(headers.get("x-csrf-token")).toBe("admin-csrf");
});

const at = "2026-10-19T00:00:00.000Z";
const amounts = { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };

function ticket(
  phase: "queued" | "ready" | "released" = "queued",
  overrides: Record<string, unknown> = {},
) {
  const lease =
    phase === "ready" || phase === "released"
      ? {
          id: ids.lease,
          generation: 1,
          version: 1,
          state: "active",
          claimBy: at,
          claimedAt: null,
          expiresAt: "2026-10-19T01:00:00.000Z",
          renewUntil: "2026-10-20T00:00:00.000Z",
          revokedAt: null,
        }
      : null;
  return {
    id: ids.ticket,
    consumerId: ids.consumer,
    phase,
    version: 1,
    pinnedImageVersionId: ids.image,
    terminalReason: phase === "released" ? "consumer_release" : null,
    cleanupStatus: phase === "released" ? "complete" : "not_needed",
    createdAt: at,
    updatedAt: at,
    readyAt: phase === "ready" || phase === "released" ? at : null,
    releasedAt: phase === "released" ? at : null,
    acceptedRequest: {
      image: { versionId: ids.image },
      resources: {
        request: amounts,
        limit: amounts,
        scratchEnforcement: "best_effort",
        isolation: "shared_kernel",
        accelerators: [],
      },
      networkProfileId: ids.network,
      kind: "container",
      allowedArchitectures: ["amd64"],
      allowedProviders: ["docker"],
      locality: "local_only",
      siteIds: ["lab"],
      requiredLabels: {},
      requiredCapabilities: [],
      storage: [],
      access: { protocol: "ssh" },
      lease: {
        requestedSeconds: 900,
        maximumLifetimeSeconds: 86400,
        queueTimeoutSeconds: 1800,
        provisioningTimeoutSeconds: 1200,
        expiryPolicyId: ids.network,
        maximumTtlSeconds: 900,
      },
      labels: {},
    },
    pinnedProfileRevisions: {
      networkProfileRevisionId: ids.network,
      storageProfileRevisionIds: [],
    },
    queueDeadline: "2026-10-19T00:30:00.000Z",
    provisioningDeadline: null,
    lease,
    placement:
      phase === "ready" || phase === "released"
        ? {
            machineId: ids.machine,
            nodeId: ids.node,
            provider: "docker",
            architecture: "amd64",
            imageArtifactId: ids.artifact,
          }
        : null,
    health: { state: "healthy", observedAt: at, reasonCodes: [] },
    scheduling: {
      checkedAt: at,
      reasonCodes: [],
      matchingNodeCount: 1,
      nextCheckAt: null,
    },
    renewalPending: null,
    cleanupBlockedResources: [],
    ...overrides,
  };
}
function response(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
function acquireRequest() {
  return {
    image: { versionId: ids.image },
    resources: amounts,
    networkProfileId: ids.network,
  };
}

it("expands memory on the same lease and rejects a receipt for a different generation", async () => {
  const input = { leaseId: ids.lease, generation: 2, memoryMiB: 768 };
  const receipt = { ...input, ticketId: ids.ticket, maximumMemoryMiB: 1024 };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(receipt))
    .mockResolvedValueOnce(Response.json({ ...receipt, generation: 3 }));
  const tenant = new PublicHitchletClient("https://hitchlet.example", {
    auth: { kind: "bearer", token: "fixture-tenant" },
    fetch: fetcher,
  });
  await expect(
    tenant.ticketCapabilities.expandMemory(ids.ticket, input),
  ).resolves.toEqual(receipt);
  const [address, request] = fetcher.mock.calls[0]!;
  expect(String(address)).toBe(
    `https://hitchlet.example/v1/tickets/${ids.ticket}/memory`,
  );
  expect(request?.method).toBe("PUT");
  expect(request?.body).toBe(JSON.stringify(input));
  expect(new Headers(request?.headers).get("idempotency-key")).toBeTruthy();
  await expect(
    tenant.ticketCapabilities.expandMemory(ids.ticket, input),
  ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
});

it("recovers the exact delegation and checks the echoed key for the same parent", async () => {
  const requested = { recipientId: ids.consumer, request: acquireRequest() };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockRejectedValueOnce(new Error("retry response lost"))
    .mockResolvedValueOnce(
      response({
        parentTicketId: ids.ticket,
        ticketId: ids.lease,
        idempotencyKey: "another-grant",
        replayed: true,
      }),
    );
  const { grant } = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
  }).ticketDelegations;
  const unknown = await grant(ids.ticket, requested, {
    idempotencyKey: "grant-one",
  }).catch((error: unknown) => error);
  expect(unknown).toBeInstanceOf(ComputeClientError);
  if (!(unknown instanceof ComputeClientError))
    throw new Error("Expected SDK error");
  const original = unknown.recovery.preparedDelegation;
  expect(original).toEqual({
    parentTicketId: ids.ticket,
    idempotencyKey: "grant-one",
    request: requested,
  });
  if (original === undefined) throw new Error("Missing original delegation");
  await expect(
    grant(original.parentTicketId, original.request, {
      idempotencyKey: original.idempotencyKey,
    }),
  ).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
    recovery: { preparedDelegation: original },
  });
  for (const [url, init] of fetcher.mock.calls) {
    expect(String(url)).toBe(
      `https://hitchlet.invalid/v1/tickets/${ids.ticket}/delegations`,
    );
    expect(new Headers(init?.headers).get("idempotency-key")).toBe("grant-one");
    expect(init?.body).toBe(JSON.stringify(requested));
  }
});

it("exposes a durable rejection only for the keyed delegation and rejects invalid keys before sending", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    response(
      {
        error: {
          code: "environment_unsupported",
          message: "unsupported",
          details: {},
          requestId: ids.renewal,
          retryable: false,
          operationOutcome: "rejected",
        },
      },
      409,
    ),
  );
  const client = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
  });
  const request = { recipientId: ids.consumer, request: acquireRequest() };
  const onPrepared = vi.fn();
  await expect(
    client.ticketDelegations.grant(ids.ticket, request, {
      idempotencyKey: "grant\ninvalid",
      onPrepared,
    }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect(onPrepared).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  await expect(
    client.ticketDelegations.grant(ids.ticket, request, {
      idempotencyKey: "grant-two",
    }),
  ).rejects.toMatchObject({
    code: "environment_unsupported",
    operationOutcome: "rejected",
    recovery: { preparedDelegation: { idempotencyKey: "grant-two" } },
  });
});

it("uses the consumer Ticket contract for apply, read, end and list", async () => {
  const initial = ticket("queued", {
    status: "pending",
    progress: "queued",
    expiresAt: null,
  });
  const usable = ticket("ready", { status: "ready", expiresAt: at });
  const ending = {
    ...usable,
    phase: "releasing",
    status: "closing",
    expiresAt: null,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      response({ ticket: initial, idempotencyKey: "apply-key" }, 202),
    )
    .mockResolvedValueOnce(response(usable))
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce(response(ending, 202))
    .mockResolvedValueOnce(
      response({
        items: [
          {
            id: ids.ticket,
            consumerId: ids.consumer,
            phase: "ready",
            status: "ready",
            version: 1,
            pinnedImageVersionId: ids.image,
            terminalReason: null,
            cleanupStatus: "not_needed",
            createdAt: at,
            updatedAt: at,
            readyAt: at,
            releasedAt: null,
          },
        ],
        nextCursor: null,
      }),
    );
  const client = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
    auth: { kind: "cookie", csrfToken: "test-csrf" },
  });
  expect(client).not.toHaveProperty("legacyTickets");
  expect(Object.keys(client.tickets).sort()).toEqual([
    "acquire",
    "end",
    "get",
    "list",
    "lookupAcquire",
    "withdrawAcquire",
  ]);
  await expect(
    client.tickets.acquire(acquireRequest(), {
      idempotencyKey: "apply-key",
      async onPrepared(command) {
        expect(fetcher).not.toHaveBeenCalled();
        expect(command).toMatchObject({
          kind: "acquire",
          contract: "consumer",
          idempotencyKey: "apply-key",
        });
        expect(Object.isFrozen(command.request)).toBe(true);
      },
    }),
  ).resolves.toMatchObject({ ticket: { status: "pending" } });
  await expect(client.tickets.get(ids.ticket)).resolves.toMatchObject({
    status: "ready",
    expiresAt: at,
  });
  await expect(
    client.tickets.end(ids.ticket, {
      idempotencyKey: "end-key",
      async onPrepared(command) {
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(command).toMatchObject({
          kind: "end",
          ticketId: ids.ticket,
          request: { desiredState: "closed" },
        });
      },
    }),
  ).resolves.toMatchObject({ status: "closing" });
  await expect(client.tickets.list()).resolves.toMatchObject({
    items: [{ id: ids.ticket, status: "ready" }],
  });
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
    "POST",
    "GET",
    "PATCH",
    "PATCH",
    "GET",
  ]);
  expect(
    fetcher.mock.calls.every(
      ([, init]) =>
        new Headers(init?.headers).get("hitchlet-ticket-contract") ===
        "consumer",
    ),
  ).toBe(true);
  for (const [, request] of fetcher.mock.calls.slice(2, 4)) {
    expect(new Headers(request?.headers).get("idempotency-key")).toBe(
      "end-key",
    );
    expect(new Headers(request?.headers).get("x-csrf-token")).toBe("test-csrf");
    expect(request?.body).toBe(JSON.stringify({ desiredState: "closed" }));
  }
});

it("looks up and withdraws a prepared consumer application under its original key", async () => {
  const prepared: PreparedConsumerAcquireCommand = {
    contract: "consumer",
    schemaVersion: 1,
    kind: "acquire",
    idempotencyKey: "line-1:acquire",
    request: acquireRequest(),
  };
  const requestHash = acquireRequestHash(prepared.request, true);
  const cleanup = {
    releasedAt: at,
    cleanupStatus: "complete" as const,
    terminalReason: "consumer_cancel",
    allocationIds: [ids.lease],
    operationIds: [ids.renewal],
  };
  const closed = {
    outcome: "closed",
    requestHash,
    reason: "history_retention",
    ticketId: ids.ticket,
    closedAt: at,
    cleanup,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(response({ outcome: "unknown", requestHash }))
    .mockResolvedValueOnce(response(closed))
    .mockResolvedValueOnce(
      response({ outcome: "accepted", requestHash, ticketId: ids.ticket }),
    );
  const client = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
    auth: { kind: "cookie", csrfToken: "test-csrf" },
  });
  await expect(client.tickets.lookupAcquire(prepared)).resolves.toEqual({
    outcome: "unknown",
    requestHash,
  });
  await expect(client.tickets.withdrawAcquire(prepared)).resolves.toEqual(
    closed,
  );
  await expect(client.tickets.lookupAcquire(prepared)).resolves.toEqual({
    outcome: "accepted",
    requestHash,
    ticketId: ids.ticket,
  });

  const [lookupAddress, lookupInit] = fetcher.mock.calls[0]!;
  const lookupUrl = new URL(String(lookupAddress));
  expect(lookupUrl.pathname).toBe("/v1/ticket-acquisitions/receipt");
  expect(lookupUrl.searchParams.get("requestHash")).toBe(requestHash);
  expect(lookupInit?.method).toBe("GET");
  expect(lookupInit?.body).toBeUndefined();
  expect(new Headers(lookupInit?.headers).get("idempotency-key")).toBe(
    "line-1:acquire",
  );
  expect(new Headers(lookupInit?.headers).get("hitchlet-ticket-contract")).toBe(
    "consumer",
  );

  const [withdrawAddress, withdrawInit] = fetcher.mock.calls[1]!;
  expect(String(withdrawAddress)).toBe(
    "https://hitchlet.invalid/v1/ticket-acquisitions/withdraw",
  );
  expect(withdrawInit?.method).toBe("POST");
  expect(withdrawInit?.body).toBe(JSON.stringify(prepared.request));
  expect(new Headers(withdrawInit?.headers).get("idempotency-key")).toBe(
    "line-1:acquire",
  );
  expect(
    new Headers(withdrawInit?.headers).get("hitchlet-ticket-contract"),
  ).toBe("consumer");
});

it("refuses unbound lookup or withdrawal results before they can be mistaken for a decision", async () => {
  const prepared: PreparedConsumerAcquireCommand = {
    contract: "consumer",
    schemaVersion: 1,
    kind: "acquire",
    idempotencyKey: "line-2:acquire",
    request: acquireRequest(),
  };
  const requestHash = acquireRequestHash(prepared.request, true);
  const build = (fetcher: typeof fetch) =>
    new PublicHitchletClient("https://hitchlet.invalid", { fetch: fetcher });

  const unused = vi.fn<typeof fetch>();
  await expect(
    build(unused).tickets.lookupAcquire({ ...prepared, kind: "end" } as never),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(
    build(unused).tickets.withdrawAcquire({
      ...prepared,
      contract: "legacy",
    } as never),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect(unused).not.toHaveBeenCalled();

  const mismatch = vi.fn<typeof fetch>(async () =>
    response({
      outcome: "accepted",
      requestHash: "b".repeat(64),
      ticketId: ids.ticket,
    }),
  );
  await expect(
    build(mismatch).tickets.lookupAcquire(prepared),
  ).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
    recovery: { command: prepared, idempotencyKey: prepared.idempotencyKey },
  });

  const unknown = vi.fn<typeof fetch>(async () =>
    response({ outcome: "unknown", requestHash }),
  );
  await expect(
    build(unknown).tickets.withdrawAcquire(prepared),
  ).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });

  const inconsistent = vi.fn<typeof fetch>(async () =>
    response({
      outcome: "closed",
      requestHash,
      reason: "withdrawn",
      ticketId: ids.ticket,
      closedAt: at,
    }),
  );
  await expect(
    build(inconsistent).tickets.lookupAcquire(prepared),
  ).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });

  const missingCleanup = vi.fn<typeof fetch>(async () =>
    response({
      outcome: "closed",
      requestHash,
      reason: "history_retention",
      ticketId: ids.ticket,
      closedAt: at,
    }),
  );
  await expect(
    build(missingCleanup).tickets.lookupAcquire(prepared),
  ).rejects.toMatchObject({
    code: "INVALID_RESPONSE",
  });
});

it("keeps a closed original key distinct from a changed request or an unreadable lookup", async () => {
  const prepared: PreparedConsumerAcquireCommand = {
    contract: "consumer",
    schemaVersion: 1,
    kind: "acquire",
    idempotencyKey: "line-3:acquire",
    request: acquireRequest(),
  };
  const requestHash = acquireRequestHash(prepared.request, true);
  const cleanup = {
    releasedAt: at,
    cleanupStatus: "not_needed" as const,
    terminalReason: null,
    allocationIds: [],
    operationIds: [],
  };
  const closedFacts = {
    ticketId: ids.ticket,
    reason: "history_retention",
    closedAt: at,
    cleanup,
  };
  const closedFetch = vi.fn<typeof fetch>(async () =>
    response(
      {
        error: {
          code: "acquire_closed",
          message: "acquire_closed",
          details: closedFacts,
          retryable: false,
          requestId: ids.renewal,
          operationOutcome: "closed",
        },
      },
      409,
    ),
  );
  const closedClient = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: closedFetch,
  });
  const closedError = await closedClient.tickets
    .acquire(prepared.request, { idempotencyKey: prepared.idempotencyKey })
    .catch((error: unknown): unknown => error);
  expect(closedError).toMatchObject({
    code: "acquire_closed",
    statusCode: 409,
    operationOutcome: "closed",
    details: closedFacts,
    recovery: { command: prepared, idempotencyKey: prepared.idempotencyKey },
  });

  const reusedFetch = vi.fn<typeof fetch>(async () =>
    response(
      {
        error: {
          code: "idempotency_key_reused",
          message: "idempotency_key_reused",
          details: {},
          retryable: false,
          requestId: ids.renewal,
        },
      },
      409,
    ),
  );
  await expect(
    new PublicHitchletClient("https://hitchlet.invalid", {
      fetch: reusedFetch,
    }).tickets.lookupAcquire(prepared),
  ).rejects.toMatchObject({
    code: "idempotency_key_reused",
    statusCode: 409,
    operationOutcome: null,
    recovery: { command: prepared, idempotencyKey: prepared.idempotencyKey },
  });

  const unavailableFetch = vi.fn<typeof fetch>(async () =>
    response(
      {
        error: {
          code: "storage_unavailable",
          message: "storage_unavailable",
          details: {},
          retryable: true,
          requestId: ids.renewal,
        },
      },
      503,
    ),
  );
  await expect(
    new PublicHitchletClient("https://hitchlet.invalid", {
      fetch: unavailableFetch,
    }).tickets.lookupAcquire(prepared),
  ).rejects.toMatchObject({
    code: "storage_unavailable",
    statusCode: 503,
    operationOutcome: null,
  });
  expect(requestHash).toMatch(/^[a-f0-9]{64}$/);
});

it("returns the prepared consumer command when a write's result stays unknown", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new TypeError("connection closed"));
  const client = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
  });
  const onPrepared = vi.fn(async () => undefined);
  for (const kind of ["acquire", "end"] as const) {
    const idempotencyKey = `unknown-${kind}`;
    const write =
      kind === "acquire"
        ? client.tickets.acquire(acquireRequest(), {
            idempotencyKey,
            onPrepared,
          })
        : client.tickets.end(ids.ticket, { idempotencyKey, onPrepared });
    await expect(write).rejects.toMatchObject({
      code: "NETWORK_RESULT_UNKNOWN",
      recovery: {
        idempotencyKey,
        command: { contract: "consumer", kind, idempotencyKey },
      },
    });
    const retries = fetcher.mock.calls.slice(-2);
    expect(retries).toHaveLength(2);
    expect(
      retries.map(([, init]) =>
        new Headers(init?.headers).get("idempotency-key"),
      ),
    ).toEqual([idempotencyKey, idempotencyKey]);
    expect(retries[0]?.[1]?.body).toBe(retries[1]?.[1]?.body);
  }
  expect(onPrepared).toHaveBeenCalledTimes(2);
});

it("only accepts a cleanup proof bound to the original generation and expected manifest", async () => {
  const cleanupIdentity = {
    installationId: ids.consumer,
    allocationId: ids.machine,
    generation: 1,
    operationId: ids.renewal,
    controlVersion: 2,
    purpose: "tenant",
    runtimeIdentityId: ids.node,
    connectionRevisionId: ids.artifact,
  };
  const proof = {
    version: "1.1",
    basis: "pre_ready_cleanup",
    outcome: "not_created",
    ticketId: ids.ticket,
    consumerId: ids.consumer,
    leaseId: ids.lease,
    generation: 1,
    allocationId: ids.machine,
    cleanupOperationId: cleanupIdentity.operationId,
    cleanupControlVersion: cleanupIdentity.controlVersion,
    createIdentity: {
      ...cleanupIdentity,
      operationId: ids.image,
      controlVersion: 1,
    },
    cleanupIdentity,
    cleanupManifest: { id: ids.network, hash: "a".repeat(64) },
    createJournal: { operationId: ids.image, attemptCount: 0, effects: [] },
    objects: [],
    receipts: [],
    after: null,
    claimState: "released",
    leaseState: "revoked",
    providerCleanup: "complete",
    producer: "controller.allocation.cleanup",
    readAtMs: Date.parse(at),
    io: "unknown",
    wholeScopeWriteExclusion: "unknown",
  };
  const fetcher = vi.fn<typeof fetch>();
  for (const mismatch of [
    { ticketId: ids.consumer },
    { leaseId: ids.consumer },
    { generation: 2 },
    { allocationId: ids.consumer },
    { cleanupOperationId: ids.image },
    { cleanupControlVersion: 3 },
    { cleanupManifest: { ...proof.cleanupManifest, hash: "b".repeat(64) } },
  ]) {
    fetcher.mockResolvedValueOnce(response({ ...proof, ...mismatch }));
  }
  fetcher.mockResolvedValueOnce(response(proof));
  const client = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
  });
  const query = {
    leaseId: ids.lease,
    generation: 1,
    expected: {
      allocationId: ids.machine,
      cleanupOperationId: cleanupIdentity.operationId,
      cleanupControlVersion: cleanupIdentity.controlVersion,
      manifestId: proof.cleanupManifest.id,
      manifestHash: proof.cleanupManifest.hash,
    },
  };
  for (let index = 0; index < 7; ++index) {
    await expect(
      client.ticketEvidence.cleanupProof(ids.ticket, query),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      recovery: { ticketId: ids.ticket },
    });
  }
  await expect(
    client.ticketEvidence.cleanupProof(ids.ticket, query),
  ).resolves.toEqual(proof);
});

it("rejects an access grant for a different Ticket, lease or generation", async () => {
  const grant = {
    ticketId: ids.ticket,
    leaseId: ids.lease,
    generation: 1,
    leaseVersion: 2,
    access: {
      protocol: "ssh",
      host: "workspace.invalid",
      port: 22,
      username: "workspace",
      hostKeyFingerprint: null,
      expiresAt: at,
    },
    authentication: {
      kind: "client_public_key",
      publicKeyFingerprint: "fixture",
    },
  };
  const fetcher = vi.fn<typeof fetch>();
  fetcher.mockResolvedValueOnce(response(grant));
  for (const mismatch of [
    { ticketId: ids.consumer },
    { leaseId: ids.consumer },
    { generation: 2 },
  ]) {
    fetcher.mockResolvedValueOnce(response({ ...grant, ...mismatch }));
  }
  fetcher.mockResolvedValueOnce(response(grant));
  const client = new PublicHitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
  });
  const command = {
    schemaVersion: 1 as const,
    kind: "access" as const,
    ticketId: ids.ticket,
    leaseId: ids.lease,
    request: { generation: 1 },
    idempotencyKey: "replay-access",
  };
  const { leaseId, ...oldCommand } = command;
  await expect(
    client.ticketCapabilities.resumeAccess(oldCommand),
  ).resolves.toMatchObject({ leaseId });
  for (let index = 0; index < 3; ++index) {
    await expect(
      client.ticketCapabilities.resumeAccess(command),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      recovery: { command },
    });
  }
  await expect(
    client.ticketCapabilities.resumeAccess(command),
  ).resolves.toEqual(grant);
  expect(fetcher.mock.calls.map(([, init]) => init?.body)).toEqual(
    Array.from({ length: 5 }, () => JSON.stringify(command.request)),
  );
});
function pendingRenewal(state: "pending" | "confirmed" = "pending") {
  const receipt = {
    renewalId: ids.renewal,
    ticketId: ids.ticket,
    generation: 1,
    leaseId: ids.lease,
    leaseVersion: 2,
    claimedAt: at,
    expiresAt: "2026-10-19T02:00:00.000Z",
    renewUntil: "2026-10-20T00:00:00.000Z",
    offlineEnforcement: "not_guaranteed",
    guardAcknowledgementId: null,
  };
  return {
    id: ids.renewal,
    leaseId: ids.lease,
    proposedVersion: 2,
    proposedExpiresAt: "2026-10-19T02:00:00.000Z",
    isInitialClaim: true,
    decisionDeadline: "2026-10-20T00:01:00.000Z",
    createdAt: at,
    updatedAt: at,
    state,
    reasonCode: null,
    confirmedReceipt: state === "confirmed" ? receipt : null,
  };
}
const acquireReceipt = (key: string) => ({
  ticket: ticket(),
  idempotencyKey: key,
});

afterEach(() => vi.restoreAllMocks());

describe("HitchletClient consumer surface", () => {
  it("rejects an invalid environment page asynchronously without sending a request", async () => {
    const fetcher = vi.fn(async () =>
      response({ items: [], nextCursor: null }),
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(client.environments.list({ limit: 0 })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("decodes renewed receipts with root and nested response extensions", async () => {
    const receipt = {
      renewalId: ids.renewal,
      ticketId: ids.ticket,
      generation: 1,
      leaseId: ids.lease,
      leaseVersion: 2,
      claimedAt: at,
      expiresAt: "2026-10-19T02:00:00.000Z",
      renewUntil: "2026-10-20T00:00:00.000Z",
      offlineEnforcement: "not_guaranteed",
      guardAcknowledgementId: null,
    };
    const command: PreparedTicketCommand = {
      schemaVersion: 1,
      kind: "renew",
      idempotencyKey: "renew-with-extensions",
      ticketId: ids.ticket,
      request: { generation: 1, expectedLeaseVersion: 1, requestedTtlSec: 900 },
    };
    const fetcher = vi.fn(async () =>
      response({
        outcome: "confirmed",
        renewalId: ids.renewal,
        receipt: { ...receipt, nestedExtension: { trace: true } },
        extension: { source: "future-server" },
      }),
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });

    await expect(client.legacyTickets.resume(command)).resolves.toMatchObject({
      renewalId: ids.renewal,
      leaseVersion: 2,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("selects the extended direct renewal receipt before trying an outcome envelope", async () => {
    const command: PreparedTicketCommand = {
      schemaVersion: 1,
      kind: "renew",
      idempotencyKey: "direct-renew-with-extension",
      ticketId: ids.ticket,
      request: { generation: 1, expectedLeaseVersion: 1, requestedTtlSec: 900 },
    };
    const fetcher = vi.fn(async () =>
      response({
        renewalId: ids.renewal,
        ticketId: ids.ticket,
        generation: 1,
        leaseId: ids.lease,
        leaseVersion: 2,
        claimedAt: at,
        expiresAt: "2026-10-19T02:00:00.000Z",
        renewUntil: "2026-10-20T00:00:00.000Z",
        offlineEnforcement: "not_guaranteed",
        guardAcknowledgementId: null,
        extension: true,
      }),
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });

    await expect(client.legacyTickets.resume(command)).resolves.toMatchObject({
      renewalId: ids.renewal,
      leaseVersion: 2,
    });
  });

  it("keeps health available and injects bearer or cookie/CSRF auth without putting credentials in URLs", async () => {
    const bearerFetch = vi.fn<typeof fetch>(async () =>
      response({
        status: "ok",
        stage: "D05",
        executionMode: "simulator",
        recoveryState: "ready",
      }),
    );
    const bearer = new HitchletClient("http://localhost:3000", {
      fetch: bearerFetch,
      auth: { kind: "bearer", token: "secret-token" },
    });
    await expect(bearer.health()).resolves.toMatchObject({ stage: "D05" });
    expect(bearerFetch.mock.calls[0]?.[0]).toBeInstanceOf(URL);
    expect(String(bearerFetch.mock.calls[0]?.[0])).not.toContain(
      "secret-token",
    );
    expect(
      new Headers(bearerFetch.mock.calls[0]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer secret-token");

    const cookieFetch = vi.fn<typeof fetch>(async () =>
      response(ticket("queued"), 202),
    );
    const cookie = new HitchletClient("http://localhost:3000", {
      fetch: cookieFetch,
      auth: { kind: "cookie", csrfToken: "csrf-secret" },
    });
    await cookie.legacyTickets.cancel(ids.ticket);
    const init = cookieFetch.mock.calls[0]?.[1];
    expect(init?.credentials).toBe("include");
    expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("csrf-secret");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    expect(String(cookieFetch.mock.calls[0]?.[0])).not.toContain("csrf-secret");
  });

  it("awaits prepared persistence before sending and does not send when persistence fails", async () => {
    let saved = false;
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(saved).toBe(true);
        return response(
          acquireReceipt(
            new Headers(init?.headers).get("Idempotency-Key") ?? "",
          ),
          202,
        );
      },
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    const receipt = await client.legacyTickets.acquire(acquireRequest(), {
      onPrepared: async (command) => {
        expect(Object.isFrozen(command)).toBe(true);
        saved = true;
      },
    });
    expect(receipt.ticket.id).toBe(ids.ticket);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const failingFetch = vi.fn();
    const failing = new HitchletClient("http://localhost", {
      fetch: failingFetch,
    });
    await expect(
      failing.legacyTickets.acquire(acquireRequest(), {
        onPrepared: async () => {
          throw new Error("disk full");
        },
      }),
    ).rejects.toMatchObject({ code: "PREPARED_COMMAND_SAVE_FAILED" });
    expect(failingFetch).not.toHaveBeenCalled();
  });

  it("freezes a deep request snapshot and retries a lost write with identical key and body", async () => {
    const mutable = acquireRequest();
    const calls: Array<{ key: string | null; body: string | undefined }> = [];
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          key: new Headers(init?.headers).get("Idempotency-Key"),
          body: init?.body?.toString(),
        });
        if (calls.length === 1)
          throw new TypeError("connection reset after send");
        return response(acquireReceipt(calls[1]?.key ?? ""), 202);
      },
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    const saved: PreparedTicketCommand[] = [];
    const operation = client.legacyTickets.acquire(mutable, {
      idempotencyKey: "acquire-key",
      onPrepared: async (command) => {
        saved.push(command);
      },
    });
    mutable.resources.cpuMillis = 8000;
    await operation;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(calls[0]?.key).toBe("acquire-key");
    expect(calls[1]).toEqual(calls[0]);
    expect(JSON.parse(calls[0]?.body ?? "{}").resources.cpuMillis).toBe(1000);
    expect(saved).toHaveLength(1);
  });

  it("resumes a saved renewal in a new client without rereading the Ticket and polls only its original renewal", async () => {
    const command: PreparedTicketCommand = {
      schemaVersion: 1,
      kind: "renew",
      idempotencyKey: "renew-key",
      ticketId: ids.ticket,
      request: {
        generation: 1,
        expectedLeaseVersion: 1,
        requestedTtlSec: 3600,
      },
    };
    const urls: string[] = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/renew"))
        return response(
          {
            outcome: "pending",
            renewal: pendingRenewal(),
            location: `/v1/tickets/${ids.ticket}/renewals/${ids.renewal}`,
            lastConfirmedExpiresAt: at,
          },
          202,
        );
      if (url.endsWith(`/renewals/${ids.renewal}`))
        return response(pendingRenewal("confirmed"));
      throw new Error(`Unexpected read ${url}`);
    });
    const client = new HitchletClient("http://localhost", {
      fetch: fetcher,
      now: () => Date.parse(at),
      sleep: async () => undefined,
    });
    const receipt = await client.legacyTickets.resume(command);
    expect(receipt.renewalId).toBe(ids.renewal);
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => !url.endsWith(`/tickets/${ids.ticket}`))).toBe(
      true,
    );
  });

  it("validates resume commands, rejects unknown fields, and does not freeze the caller's saved object", async () => {
    const command: PreparedTicketCommand = {
      schemaVersion: 1,
      kind: "cancel",
      idempotencyKey: "cancel-key",
      ticketId: ids.ticket,
      request: {},
    };
    const fetcher = vi.fn(async () => response(ticket("queued"), 202));
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await client.legacyTickets.resume(command);
    expect(Object.isFrozen(command)).toBe(false);
    const invalid = { ...command, surprise: true };
    await expect(client.legacyTickets.resume(invalid)).rejects.toMatchObject({
      code: "INVALID_PREPARED_COMMAND",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects same-key changed intent and a same-key command for another Ticket", async () => {
    const fetcher = vi.fn(async () => response(ticket("queued"), 202));
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await client.legacyTickets.cancel(
      ids.ticket,
      { reason: "done" },
      { idempotencyKey: "cancel-key" },
    );
    await expect(
      client.legacyTickets.cancel(
        ids.ticket,
        { reason: "different" },
        { idempotencyKey: "cancel-key" },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    await expect(
      client.legacyTickets.cancel(
        ids.consumer,
        { reason: "done" },
        { idempotencyKey: "cancel-key" },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("returns recovery data when the original renewal stays pending, and rejects same-key changes", async () => {
    let now = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/renew"))
        return response(
          {
            outcome: "pending",
            renewal: pendingRenewal(),
            location: "renewal",
            lastConfirmedExpiresAt: at,
          },
          202,
        );
      return response(pendingRenewal());
    });
    const client = new HitchletClient("http://localhost", {
      fetch: fetcher,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const command: PreparedTicketCommand = {
      schemaVersion: 1,
      kind: "renew",
      idempotencyKey: "same",
      ticketId: ids.ticket,
      request: { generation: 1, expectedLeaseVersion: 1, requestedTtlSec: 900 },
    };
    const error = await client.legacyTickets
      .resume(command)
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ComputeClientError);
    expect(error).toMatchObject({
      code: "RENEWAL_PENDING",
      recovery: {
        command,
        ticketId: ids.ticket,
        renewalId: ids.renewal,
        idempotencyKey: "same",
      },
    });
    const conflictingCommand = { ...command, ticketId: ids.consumer };
    await expect(
      client.legacyTickets.resume(conflictingCommand),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
  });

  it("does not turn a 409/412 version conflict into a fresh proposal", async () => {
    let reads = 0;
    let writes = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/renew")) {
        writes += 1;
        return response(
          {
            error: {
              code: "VERSION_CONFLICT",
              message: "changed",
              details: {},
              retryable: false,
              requestId: ids.renewal,
            },
          },
          412,
        );
      }
      reads += 1;
      return response(ticket("ready"));
    });
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(client.legacyTickets.claim(ids.ticket)).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
    });
    expect(reads).toBe(1);
    expect(writes).toBe(1);
  });

  it("marks explicit rejected renewal separately from its actual HTTP status", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/renew"))
        return response(
          {
            outcome: "rejected",
            renewal: {
              id: ids.renewal,
              leaseId: ids.lease,
              proposedVersion: 2,
              proposedExpiresAt: "2026-10-19T02:00:00.000Z",
              isInitialClaim: true,
              decisionDeadline: "2026-10-20T00:01:00.000Z",
              createdAt: at,
              updatedAt: at,
              state: "rejected",
              reasonCode: "quota_changed",
              confirmedReceipt: null,
            },
            reasonCode: "quota_changed",
          },
          409,
        );
      return response(ticket("ready"));
    });
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(
      client.legacyTickets.claim(ids.ticket, { idempotencyKey: "claim-key" }),
    ).rejects.toMatchObject({
      code: "quota_changed",
      statusCode: 409,
      operationOutcome: "rejected",
      recovery: { idempotencyKey: "claim-key" },
    });
  });

  it("preserves rejected renewal state when discovered by a successful poll GET", async () => {
    let now = 0;
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/renewals/"))
        return response(
          {
            ...pendingRenewal(),
            state: "rejected",
            reasonCode: "quota_changed",
          },
          200,
        );
      if (String(input).endsWith("/renew"))
        return response(
          {
            outcome: "pending",
            renewal: pendingRenewal(),
            location: "renewal",
            lastConfirmedExpiresAt: at,
          },
          202,
        );
      return response(ticket("ready"));
    });
    const client = new HitchletClient("http://localhost", {
      fetch: fetcher,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    const error = await client.legacyTickets
      .claim(ids.ticket, { idempotencyKey: "claim-key" })
      .catch((value: unknown) => value);
    expect(error).toMatchObject({
      code: "quota_changed",
      statusCode: 200,
      operationOutcome: "rejected",
      recovery: { idempotencyKey: "claim-key" },
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("reads, waits, claims, gets access, renewals and releases through their typed routes", async () => {
    const routes: string[] = [];
    const claimed = ticket("ready", {
      lease: {
        id: ids.lease,
        generation: 1,
        version: 2,
        state: "active",
        claimBy: at,
        claimedAt: at,
        expiresAt: "2026-10-19T02:00:00.000Z",
        renewUntil: "2026-10-20T00:00:00.000Z",
        revokedAt: null,
      },
    });
    const releasing = ticket("ready", {
      phase: "releasing",
      terminalReason: "consumer_release",
      cleanupStatus: "pending",
      releasedAt: null,
    });
    const access = {
      ticketId: ids.ticket,
      leaseId: ids.lease,
      leaseVersion: 2,
      generation: 1,
      access: {
        protocol: "ssh",
        host: "dev.example",
        port: 22,
        username: "tenant",
        hostKeyFingerprint: "SHA256:host",
        expiresAt: at,
      },
      authentication: {
        kind: "ssh_certificate",
        certificate: "ephemeral-certificate",
      },
    };
    const receipt = {
      renewalId: ids.renewal,
      ticketId: ids.ticket,
      generation: 1,
      leaseId: ids.lease,
      leaseVersion: 2,
      claimedAt: at,
      expiresAt: "2026-10-19T02:00:00.000Z",
      renewUntil: "2026-10-20T00:00:00.000Z",
      offlineEnforcement: "not_guaranteed",
      guardAcknowledgementId: null,
    };
    let claimConfirmed = false;
    let releaseRequested = false;
    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        routes.push(`${init?.method ?? "GET"} ${url.pathname}`);
        if (
          url.pathname === `/v1/tickets/${ids.ticket}` &&
          init?.method === "GET"
        )
          return response(
            releaseRequested
              ? ticket("released")
              : claimConfirmed
                ? claimed
                : ticket("ready"),
          );
        if (url.pathname === "/v1/tickets" && init?.method === "GET") {
          const value = ticket("queued");
          return response({
            items: [
              {
                id: value.id,
                consumerId: value.consumerId,
                phase: value.phase,
                version: value.version,
                pinnedImageVersionId: value.pinnedImageVersionId,
                terminalReason: value.terminalReason,
                cleanupStatus: value.cleanupStatus,
                createdAt: value.createdAt,
                updatedAt: value.updatedAt,
                readyAt: value.readyAt,
                releasedAt: value.releasedAt,
              },
            ],
            nextCursor: null,
          });
        }
        if (url.pathname.endsWith("/renew") && init?.method === "POST") {
          claimConfirmed = true;
          return response(receipt, 200);
        }
        if (url.pathname.endsWith(`/renewals/${ids.renewal}`))
          return response(pendingRenewal("confirmed"));
        if (url.pathname.endsWith("/access"))
          return response(access, 200, {
            "Cache-Control": "no-store",
            Pragma: "no-cache",
          });
        if (url.pathname.endsWith("/release")) {
          releaseRequested = true;
          return response(releasing, 202);
        }
        if (
          url.pathname ===
          "/v1/image-versions/00000000-0000-4000-8000-00000000000a"
        )
          return response({
            id: "00000000-0000-4000-8000-00000000000a",
            imageId: ids.image,
            version: "v1",
            status: "published",
            minimumResources: amounts,
            artifacts: [
              {
                id: ids.artifact,
                provider: "docker",
                kind: "container",
                architecture: "amd64",
                guestOs: "linux",
                digest: `sha256:${"a".repeat(64)}`,
                accessProtocols: ["ssh"],
              },
            ],
          });
        throw new Error(`Unexpected route ${init?.method} ${url.pathname}`);
      },
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(client.legacyTickets.get(ids.ticket)).resolves.toMatchObject({
      id: ids.ticket,
    });
    await expect(client.legacyTickets.list()).resolves.toMatchObject({
      items: [{ id: ids.ticket }],
      nextCursor: null,
    });
    await expect(
      client.legacyTickets.waitUntilReady(ids.ticket),
    ).resolves.toMatchObject({
      phase: "ready",
      lease: { state: "active" },
      placement: { nodeId: ids.node },
    });
    await expect(
      client.legacyTickets.claim(ids.ticket, { idempotencyKey: "claim-key" }),
    ).resolves.toEqual(receipt);
    await expect(
      client.legacyTickets.getRenewal(ids.ticket, ids.renewal),
    ).resolves.toMatchObject({ state: "confirmed" });
    await expect(
      client.legacyTickets.getAccess(ids.ticket, {
        idempotencyKey: "access-key",
      }),
    ).resolves.toEqual(access);
    await expect(
      client.legacyTickets.release(
        ids.ticket,
        { reclaimable: true },
        { idempotencyKey: "release-key" },
      ),
    ).resolves.toMatchObject({ phase: "releasing" });
    await expect(
      client.legacyTickets.waitUntilReleased(ids.ticket),
    ).resolves.toMatchObject({ phase: "released", cleanupStatus: "complete" });
    await expect(
      client.images.getVersion("00000000-0000-4000-8000-00000000000a"),
    ).resolves.toMatchObject({ status: "published" });
    expect(routes).toContain(`POST /v1/tickets/${ids.ticket}/renew`);
    expect(routes).toContain(`POST /v1/tickets/${ids.ticket}/release`);
    expect(routes).toContain(`POST /v1/tickets/${ids.ticket}/access`);
  });

  it("stops a local wait on cancellation or a hanging fetch without writing to the Ticket", async () => {
    let calls = 0;
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        if (calls > 1)
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        return response(ticket("queued"));
      },
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(
      client.legacyTickets.waitUntilReady(ids.ticket, {
        timeoutMilliseconds: 20,
      }),
    ).rejects.toMatchObject({ code: "WAIT_TIMEOUT" });
    expect(
      fetcher.mock.calls.every(([, init]) => init?.method !== "POST"),
    ).toBe(true);

    const cancelledFetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const cancelledClient = new HitchletClient("http://localhost", {
      fetch: cancelledFetcher,
    });
    let cancelled = false;
    const timer = setTimeout(() => {
      cancelled = true;
    }, 5);
    await expect(
      cancelledClient.legacyTickets.waitUntilReady(ids.ticket, {
        timeoutMilliseconds: 1000,
        isCancelled: () => cancelled,
      }),
    ).rejects.toMatchObject({ code: "WAIT_CANCELLED" });
    clearTimeout(timer);
    expect(
      cancelledFetcher.mock.calls.every(([, init]) => init?.method !== "POST"),
    ).toBe(true);
  });

  it("passes large opaque cursors through as strings and rejects invalid image responses", async () => {
    const cursor = "9223372036854775807";
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).searchParams.get("cursor")).toBe(cursor);
      return response({ items: [], nextCursor: "next" });
    });
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(client.images.list({ cursor })).resolves.toEqual({
      items: [],
      nextCursor: "next",
    });

    const invalid = new HitchletClient("http://localhost", {
      fetch: async () =>
        response({ items: [{ secret: "leak" }], nextCursor: null }),
    });
    await expect(invalid.images.list()).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });
});

describe("original-key preparation and rejection boundaries", () => {
  it.each([14_000, 16_000])(
    "claim and renew still submit after a %i ms Ticket read",
    async (delay) => {
      for (const kind of ["claim", "renew"] as const) {
        let now = Date.parse(at);
        const writes: { key: string | null; body: unknown }[] = [];
        let prepared: PreparedTicketCommand | undefined;
        const client = new HitchletClient("http://localhost", {
          now: () => now,
          fetch: async (input, init) => {
            if (String(input).endsWith("/renew")) {
              writes.push({
                key: new Headers(init?.headers).get("Idempotency-Key"),
                body: JSON.parse(String(init?.body)),
              });
              return response(pendingRenewal("confirmed").confirmedReceipt);
            }
            now += delay;
            return response(ticket("ready"));
          },
        });
        const options = {
          idempotencyKey: "original-delayed-key",
          onPrepared: async (command: PreparedTicketCommand) => {
            prepared = command;
            now += 16_000;
          },
        };
        const result =
          kind === "claim"
            ? await client.legacyTickets.claim(ids.ticket, options)
            : await client.legacyTickets.renew(ids.ticket, {}, options);
        expect(result.leaseVersion).toBe(2);
        expect(writes).toEqual([
          {
            key: "original-delayed-key",
            body: { generation: 1, expectedLeaseVersion: 1 },
          },
        ]);
        expect(prepared).toMatchObject({
          kind: "renew",
          idempotencyKey: "original-delayed-key",
          request: writes[0]!.body,
        });
      }
    },
  );
  it("does not infer no Ticket from an ordinary 422 or unrelated rejection marker", async () => {
    const fetcher = vi.fn(async () =>
      response(
        {
          error: {
            code: "invalid_request",
            message: "invalid",
            details: {},
            retryable: false,
            requestId: ids.renewal,
          },
        },
        422,
      ),
    );
    const client = new HitchletClient("http://localhost", { fetch: fetcher });
    await expect(
      client.legacyTickets.acquire(acquireRequest(), {
        idempotencyKey: "same",
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      operationOutcome: null,
    });
    const unrelated = new HitchletClient("http://localhost", {
      fetch: async () =>
        response(
          {
            error: {
              code: "invalid_request",
              message: "invalid",
              details: {},
              retryable: false,
              requestId: ids.renewal,
              operationOutcome: "rejected",
            },
          },
          422,
        ),
    });
    await expect(unrelated.legacyTickets.get(ids.ticket)).rejects.toMatchObject(
      {
        operationOutcome: null,
      },
    );
  });
});
