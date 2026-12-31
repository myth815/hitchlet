import { afterEach, describe, expect, it, vi } from "vitest";
import { ComputeClientError, HitchletClient } from "../src/index.js";
import { acquireRequestHash } from "@hitchlet/contracts";
import type { PreparedConsumerAcquireCommand } from "@hitchlet/contracts/public";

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
it("requests project capabilities while accepting the original catalog from an older controller", async () => {
  const legacy = {
    observedAtMs: Date.now(),
    quota: {
      maxQueuedTickets: 10,
      maxActiveTickets: 2,
      maxLeaseTtlSeconds: 1800,
      maxLifetimeSeconds: 86400,
      maxResources: { cpuMillis: 3000, memoryMiB: 4096, scratchMiB: 8192 },
      defaultExpiryPolicyId: ids.image,
    },
    networks: [
      { id: ids.network, name: "Office", revisionId: ids.image, revision: 1 },
    ],
    versions: [],
    nodes: [],
    storage: [],
  };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(legacy));
  const tenant = new HitchletClient("https://hitchlet.example", {
    auth: { kind: "bearer", token: "test-token" },
    fetch: fetcher,
  });
  await expect(tenant.catalog()).resolves.toEqual(legacy);
  expect(fetcher).toHaveBeenCalledOnce();
  const [address, request] = fetcher.mock.calls[0]!;
  const url = new URL(String(address));
  expect(request?.method).toBe("GET");
  expect(url.pathname).toBe("/v1/catalog");
  expect(url.searchParams.get("include")).toBe("deviceAccess");
  expect(url.searchParams.get("projectCapabilities")).toBe("true");

  const macos = {
    ...legacy,
    defaultNetworkProfileId: ids.network,
    macosVmNetworkNodes: [ids.node],
    networks: [
      {
        ...legacy.networks[0],
        project: {
          services: false,
          linuxVm: false,
          designatedExit: false,
          macosVm: { services: true },
        },
      },
    ],
  };
  fetcher.mockResolvedValueOnce(Response.json(macos));
  await expect(tenant.catalog()).resolves.toEqual(macos);
});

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
  const tenant = new HitchletClient("https://hitchlet.example", {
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
  const admin = new HitchletClient("https://hitchlet.example", {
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
  const tenant = new HitchletClient("https://hitchlet.example", {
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
  const { grant } = new HitchletClient("https://hitchlet.invalid", {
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
  const client = new HitchletClient("https://hitchlet.invalid", {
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
  const client = new HitchletClient("https://hitchlet.invalid", {
    fetch: fetcher,
    auth: { kind: "cookie", csrfToken: "test-csrf" },
  });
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
  const client = new HitchletClient("https://hitchlet.invalid", {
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

  const [withdrawAddress, withdrawInit] = fetcher.mock.calls[1]!;
  expect(String(withdrawAddress)).toBe(
    "https://hitchlet.invalid/v1/ticket-acquisitions/withdraw",
  );
  expect(withdrawInit?.method).toBe("POST");
  expect(withdrawInit?.body).toBe(JSON.stringify(prepared.request));
  expect(new Headers(withdrawInit?.headers).get("idempotency-key")).toBe(
    "line-1:acquire",
  );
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
    new HitchletClient("https://hitchlet.invalid", { fetch: fetcher });

  const unused = vi.fn<typeof fetch>();
  await expect(
    build(unused).tickets.lookupAcquire({ ...prepared, kind: "end" } as never),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(
    build(unused).tickets.withdrawAcquire({
      ...prepared,
      contract: "invalid",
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
  const closedClient = new HitchletClient("https://hitchlet.invalid", {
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
    new HitchletClient("https://hitchlet.invalid", {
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
    new HitchletClient("https://hitchlet.invalid", {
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
  const client = new HitchletClient("https://hitchlet.invalid", {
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
  const client = new HitchletClient("https://hitchlet.invalid", {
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
  const client = new HitchletClient("https://hitchlet.invalid", {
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
  await expect(
    client.ticketCapabilities.resumeAccess(command),
  ).resolves.toEqual(grant);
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
  const restored = JSON.parse(JSON.stringify(command));
  await expect(
    client.ticketCapabilities.resumeAccess({
      ...restored,
      ticketId: ids.consumer,
    }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
  await expect(
    client.ticketCapabilities.resumeAccess({
      ...restored,
      request: { generation: 2 },
    }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
  await expect(
    client.ticketCapabilities.resumeAccess({ ...restored, unexpected: true }),
  ).rejects.toMatchObject({ code: "INVALID_PREPARED_COMMAND" });
  expect(Object.isFrozen(restored)).toBe(false);
  expect(fetcher.mock.calls.map(([, init]) => init?.body)).toEqual(
    Array.from({ length: 5 }, () => JSON.stringify(command.request)),
  );
});
const acquireReceipt = (key: string) => ({
  ticket: ticket("queued", { status: "pending", expiresAt: null }),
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

  it("keeps health available and injects bearer or cookie/CSRF auth without putting credentials in URLs", async () => {
    const bearerFetch = vi.fn<typeof fetch>(async () =>
      response({
        status: "ok",
        executionMode: "simulator",
        recoveryState: "ready",
      }),
    );
    const bearer = new HitchletClient("http://localhost:3000", {
      fetch: bearerFetch,
      auth: { kind: "bearer", token: "secret-token" },
    });
    await expect(bearer.health()).resolves.toEqual({
      status: "ok",
      executionMode: "simulator",
      recoveryState: "ready",
    });
    expect(bearerFetch.mock.calls[0]?.[0]).toBeInstanceOf(URL);
    expect(String(bearerFetch.mock.calls[0]?.[0])).not.toContain(
      "secret-token",
    );
    expect(
      new Headers(bearerFetch.mock.calls[0]?.[1]?.headers).get("Authorization"),
    ).toBe("Bearer secret-token");

    const cookieFetch = vi.fn<typeof fetch>(async () =>
      response(ticket("queued", { status: "pending", expiresAt: null }), 202),
    );
    const cookie = new HitchletClient("http://localhost:3000", {
      fetch: cookieFetch,
      auth: { kind: "cookie", csrfToken: "csrf-secret" },
    });
    await cookie.tickets.end(ids.ticket);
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
    const receipt = await client.tickets.acquire(acquireRequest(), {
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
      failing.tickets.acquire(acquireRequest(), {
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
    const saved: PreparedConsumerAcquireCommand[] = [];
    const operation = client.tickets.acquire(mutable, {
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
      client.tickets.acquire(acquireRequest(), {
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
    await expect(unrelated.tickets.get(ids.ticket)).rejects.toMatchObject({
      operationOutcome: null,
    });
  });
});

it("previews and persists the same profile and shared project for both Ticket entry points", async () => {
  const network = { mode: "join" as const, networkId: ids.node };
  const environment = {
    environment: { mode: "requirements" as const, os: "linux" as const },
  };
  for (const body of [
    { ...environment, networkProfileId: ids.network, network },
    { ...acquireRequest(), network },
  ]) {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response({
          observedAtMs: 1,
          capacityGuaranteed: false,
          eligibleNodeIds: [],
          reasons: [],
        }),
      )
      .mockResolvedValueOnce(response(acquireReceipt("test-key"), 202));
    const client = new HitchletClient("https://hitchlet.invalid", {
      fetch: fetcher,
    });
    await client.preview(body);
    const onPrepared = vi.fn(
      async (_command: PreparedConsumerAcquireCommand) => {},
    );
    await client.tickets.acquire(body, {
      idempotencyKey: "test-key",
      onPrepared,
    });
    expect(onPrepared.mock.calls[0]?.[0].request).toEqual(body);
    expect(
      fetcher.mock.calls.map(([url, init]) => [
        String(url),
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      ["https://hitchlet.invalid/v1/catalog/preview", body],
      ["https://hitchlet.invalid/v1/tickets", body],
    ]);
  }
});
