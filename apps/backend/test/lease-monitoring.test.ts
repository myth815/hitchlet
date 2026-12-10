import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { registerLeaseMonitoringRoutes } from "../src/entrypoints/http/lease-monitoring-routes.js";
import type { LeaseAccessContext } from "@hitchlet/contracts/lease-access";
import {
  RuntimeLeaseProfileV1Schema,
  type LeaseMonitoring,
  type RuntimeLeaseProfile,
} from "@hitchlet/contracts/lease-monitoring";
import {
  RuntimeAgentResponseError,
  RuntimeAgentTransportError,
} from "@hitchlet/runtime-client";
import { exchangeRuntimeLeaseProfile } from "../src/bootstrap/providers/runtime/runtime-tool-packs.js";
import type {
  LeaseProfileRow,
  ProfileTarget,
} from "@hitchlet/sqlite/lease-monitoring";
import type { ResolveToolPackAtRuntime } from "@hitchlet/tooling";
import { expect, it, vi } from "vitest";
import { LeaseMonitoringService } from "../src/workflows/manage-environment/lease-monitoring.js";

const target: ProfileTarget = {
  allocationId: "allocation",
  generation: 1,
  containerId: "a".repeat(64),
  connectionRevisionId: "connection",
  runtimeIdentityId: "runtime",
  nodeId: "node",
};
const preference: LeaseMonitoring = {
  available: true,
  enabled: false,
  state: "off",
  latestAtMs: null,
  cpuLimitMillis: 750,
  intervalSeconds: 5,
  retentionDays: 7,
};

function row(
  leaseId: string,
  runtimeIdentityId = target.runtimeIdentityId,
): LeaseProfileRow {
  return {
    ...target,
    runtimeIdentityId,
    leaseId,
    ticketId: leaseId,
    sessionId: "session",
    openedAtMs: 10,
    enabled: 1,
    live: 1,
    stopAtMs: null,
    intervalSeconds: 1,
    retentionDays: 7,
    state: "running",
    cursorStream: null,
    cursorSequence: null,
    cursorClockOffset: null,
    lastSampleAtMs: null,
  };
}

function fixture(rows: LeaseProfileRow[] = []) {
  const lease: LeaseAccessContext = {
    leaseId: "lease",
    leaseVersion: 1,
    executionMode: "docker",
    accessSecretRef: null,
    facts: {
      generation: 1,
      phase: "ready",
      leaseState: "active",
      desiredState: "present",
      observedState: "running",
      claimedAtMs: 10,
      expiresAtMs: null,
      networkRevoked: false,
      storageRevoked: false,
    },
    readAcceptedRequest: () => undefined,
    readDeliveryAccess: () => undefined,
  };
  return {
    access: { readLeaseAccessContext: async () => lease },
    store: {
      view: vi.fn(async () => preference),
      history: vi.fn(async () => ({ samples: [], events: [] })),
      profileTarget: vi.fn(async () => ({ ...target, leaseId: lease.leaseId })),
      configure: vi.fn(async () => preference),
      dueProfiles: vi.fn(async (id?: string) =>
        id === undefined ? rows : rows.filter((entry) => entry.leaseId === id),
      ),
      recordResult: vi.fn(async (_row: LeaseProfileRow) => {}),
      prune: vi.fn(async () => {}),
    },
    failed: vi.fn(),
  };
}

it("keeps healthy leases polling while another lease on the same Runtime is hung", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const blocked = Promise.withResolvers<void>();
  const hungEntered = Promise.withResolvers<void>();
  const firstHealthy = Promise.withResolvers<void>();
  const secondHealthy = Promise.withResolvers<void>();
  const f = fixture([row("slow"), row("healthy")]);
  const resolve: ResolveToolPackAtRuntime = async () => ({
    managed: true,
    digest: "digest",
  });
  let healthChecks = 0;
  f.store.recordResult.mockImplementation(async (entry) => {
    if (entry.leaseId !== "healthy") return;
    if (++healthChecks === 1) firstHealthy.resolve();
    if (healthChecks === 2) secondHealthy.resolve();
  });
  const exchange = vi.fn(async (entry: LeaseProfileRow) => {
    if (entry.leaseId === "slow") {
      hungEntered.resolve();
      await blocked.promise;
    }
    return { state: "running" as const, samples: [] };
  });
  const service = new LeaseMonitoringService(
    f.store,
    resolve,
    f.access,
    exchange,
    f.failed,
  );
  try {
    await Promise.all([hungEntered.promise, firstHealthy.promise]);
    await vi.advanceTimersByTimeAsync(1_000);
    await secondHealthy.promise;
    expect(exchange.mock.calls.map(([entry]) => entry.leaseId)).toEqual([
      "slow",
      "healthy",
      "healthy",
    ]);
    expect(f.failed).not.toHaveBeenCalled();
  } finally {
    blocked.resolve();
    await service.close();
    vi.useRealTimers();
  }
});

it("honors the Worker limit and refreshes a queued preference before sending the request", async () => {
  const release = Promise.withResolvers<void>();
  const occupied = Promise.withResolvers<void>();
  const processed = Promise.withResolvers<void>();
  const queued = row("queued");
  const f = fixture([
    row("one", "first"),
    row("two", "second"),
    row("three", "third"),
    row("four", "fourth"),
    queued,
  ]);
  let active = 0;
  const exchange = vi.fn(async (entry: LeaseProfileRow, enabled: boolean) => {
    if (entry.leaseId === "queued") {
      processed.resolve();
      return { state: "off" as const, samples: [] };
    }
    if (++active === 4) occupied.resolve();
    await release.promise;
    active--;
    return { state: "running" as const, samples: [] };
  });
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false }),
    f.access,
    exchange,
    f.failed,
  );
  try {
    await occupied.promise;
    expect(exchange).toHaveBeenCalledTimes(4);
    queued.enabled = 0;
    queued.state = "stopping";
    release.resolve();
    await processed.promise;
    expect(exchange).toHaveBeenCalledWith(queued, false);
  } finally {
    release.resolve();
    await service.close();
  }
});

it("uses the frozen profile release to advertise and enable monitoring", async () => {
  const f = fixture();
  const resolve = vi
    .fn<ResolveToolPackAtRuntime>()
    .mockResolvedValueOnce({ managed: true, digest: null })
    .mockResolvedValueOnce({ managed: true, digest: "digest" });
  const service = new LeaseMonitoringService(
    f.store,
    resolve,
    f.access,
    async () => ({
      state: "running",
      samples: [],
    }),
    f.failed,
  );
  const settings = { enabled: true, intervalSeconds: 2, retentionDays: 7 };
  try {
    await expect(service.view("ticket", "owner")).resolves.toMatchObject({
      available: false,
    });
    await expect(
      service.configure("ticket", "owner", settings),
    ).rejects.toMatchObject({ code: "tool_pack_unsupported" });
    expect(f.store.configure).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
    f.store.profileTarget.mockResolvedValue({
      ...target,
      generation: 2,
      leaseId: "lease",
    });
    await expect(service.view("ticket", "owner")).resolves.toMatchObject({
      available: true,
    });
    await service.configure("ticket", "owner", settings);
    expect(f.store.configure).toHaveBeenCalledTimes(1);
    expect(
      resolve.mock.calls.map(([entry, tool]) => [entry.generation, tool]),
    ).toEqual([
      [1, "profile"],
      [2, "profile"],
    ]);
  } finally {
    await service.close();
  }
});

it("keeps other Runtimes polling when one Runtime has four hanging leases and rotates its queued leases", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const release = Promise.withResolvers<void>();
  const initial = Promise.withResolvers<void>();
  const secondHealthy = Promise.withResolvers<void>();
  const otherSlowLeases = Promise.withResolvers<void>();
  const f = fixture([
    row("slow-1", "slow-node"),
    row("slow-2", "slow-node"),
    row("slow-3", "slow-node"),
    row("slow-4", "slow-node"),
    row("healthy", "healthy-node"),
  ]);
  const started: string[] = [];
  let healthyCalls = 0;
  let laterSlowCalls = 0;
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false }),
    f.access,
    async (entry) => {
      started.push(entry.leaseId);
      if (started.length === 3) initial.resolve();
      if (entry.leaseId === "healthy") {
        if (++healthyCalls === 2) secondHealthy.resolve();
      } else {
        if (entry.leaseId === "slow-3" || entry.leaseId === "slow-4") {
          if (++laterSlowCalls === 2) otherSlowLeases.resolve();
        }
        await release.promise;
      }
      return { state: "running", samples: [] };
    },
    f.failed,
  );
  try {
    await initial.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await secondHealthy.promise;
    expect(started).toEqual(["slow-1", "slow-2", "healthy", "healthy"]);
    release.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    await otherSlowLeases.promise;
    expect(started.slice(4, 6)).toEqual(["slow-3", "slow-4"]);
  } finally {
    release.resolve();
    await service.close();
    vi.useRealTimers();
  }
});

it("polls 62 healthy leases in one sweep without waiting for the next timer tick", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const rows = Array.from({ length: 62 }, (_, index) => row(String(index)));
  const f = fixture(rows);
  const finished = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const started: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let recorded = 0;
  f.store.recordResult.mockImplementation(async () => {
    if (++recorded === rows.length) finished.resolve();
  });
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false }),
    f.access,
    async ({ leaseId }) => {
      started.push(leaseId);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      if (leaseId === "1") secondStarted.resolve();
      if (leaseId === "0" || leaseId === "1") await secondStarted.promise;
      inFlight--;
      return { state: "running", samples: [] };
    },
    f.failed,
  );
  try {
    await finished.promise;
    expect(started).toEqual(rows.map(({ leaseId }) => leaseId));
    expect(maxInFlight).toBe(2);
  } finally {
    secondStarted.resolve();
    await service.close();
    vi.useRealTimers();
  }
});

const profileInput: RuntimeLeaseProfile = {
  installationId: randomUUID(),
  runtimeIdentityId: randomUUID(),
  nativeEngineId: "fixture-engine",
  allocationId: randomUUID(),
  containerId: "a".repeat(64),
  generation: 1,
  sessionId: randomUUID(),
  openedAtMs: 1000,
  controllerNowMs: 1100,
  enabled: true,
  intervalSeconds: 5,
};

it("keeps polling a legacy Runtime through its strict v1 contract", async () => {
  const oom = { observedAtMs: 1100 };
  const exchangeJson = vi.fn(async (path: string, request: unknown) => {
    if (path !== "/v1/lease-profile") throw new RuntimeAgentResponseError(404);
    expect(RuntimeLeaseProfileV1Schema.safeParse(request).success).toBe(true);
    return { state: "running", samples: [], oom };
  });
  await expect(
    exchangeRuntimeLeaseProfile(
      { exchangeJson },
      { ...profileInput, enabled: false, stopAtMs: 1050 },
    ),
  ).resolves.toEqual({
    state: "running",
    samples: [],
    ooms: [oom],
  });
  expect(exchangeJson.mock.calls.map(([path]) => path)).toEqual([
    "/v3/lease-profile",
    "/v2/lease-profile",
    "/v1/lease-profile",
  ]);
  expect(exchangeJson.mock.calls[2]?.[1]).not.toHaveProperty("controllerNowMs");
  expect(exchangeJson.mock.calls[2]?.[1]).not.toHaveProperty("stopAtMs");
});

it("uses v2 telemetry directly and propagates a failure of a supported route", async () => {
  const receipt = {
    state: "running",
    samples: [],
    ooms: [],
    runtimeNowMs: 800,
  };
  const error = new RuntimeAgentResponseError(503);
  const exchangeJson = vi
    .fn()
    .mockRejectedValueOnce(new RuntimeAgentResponseError(404))
    .mockResolvedValueOnce(receipt)
    .mockRejectedValueOnce(error);
  await expect(
    exchangeRuntimeLeaseProfile({ exchangeJson }, profileInput),
  ).resolves.toEqual(receipt);
  await expect(
    exchangeRuntimeLeaseProfile({ exchangeJson }, profileInput),
  ).rejects.toBe(error);
  expect(exchangeJson.mock.calls.map(([path]) => path)).toEqual([
    "/v3/lease-profile",
    "/v2/lease-profile",
    "/v3/lease-profile",
  ]);
});

it("treats a budget exhausted during route fallback as a retryable timeout", async () => {
  let tick = 0;
  const exchangeJson = vi.fn(async () => {
    tick += 100;
    throw new RuntimeAgentResponseError(404);
  });
  await expect(
    exchangeRuntimeLeaseProfile(
      { exchangeJson },
      profileInput,
      () => 1_000,
      () => tick,
      100,
    ),
  ).rejects.toMatchObject({
    name: RuntimeAgentTransportError.name,
    retryable: true,
  });
  expect(exchangeJson).toHaveBeenCalledTimes(1);
});

it("bounds the clock by request transit while excluding time spent in Runtime", async () => {
  let tick = 0;
  const exchangeJson = vi.fn(async () => {
    tick += 1_100;
    return {
      state: "running",
      samples: [],
      sampleReceivedClockMs: 1_400,
      sampleClockMs: 1_900,
    };
  });
  const receipt = await exchangeRuntimeLeaseProfile(
    { exchangeJson },
    profileInput,
    () => 1_000,
    () => tick,
  );
  expect(receipt.sampleCenterOffsetMs).toBe(-100);
  expect(receipt.sampleClockUpperOffsetMs).toBe(201);
});

it("drains the in-flight terminal receipt before Fastify closes the ledger", async () => {
  const f = fixture([row("final")]);
  const exchangeEntered = Promise.withResolvers<void>();
  const releaseReceipt = Promise.withResolvers<void>();
  const monitoringClose = Promise.withResolvers<void>();
  const events: string[] = [];
  const terminalId = randomUUID();
  f.store.recordResult.mockImplementation(async () => {
    events.push("terminal persisted");
  });
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false, digest: null }),
    f.access,
    async (_row, _enabled, ack) => {
      if (ack === terminalId) {
        events.push("terminal acknowledged");
        return { state: "off", samples: [] };
      }
      exchangeEntered.resolve();
      await releaseReceipt.promise;
      return { state: "off", samples: [], terminalId };
    },
    f.failed,
  );
  const closeMonitoring = service.close.bind(service);
  vi.spyOn(service, "close").mockImplementation(async () => {
    monitoringClose.resolve();
    await closeMonitoring();
  });
  const app = Fastify();
  registerLeaseMonitoringRoutes(
    app,
    service,
    async () => {
      throw new Error("No HTTP request is needed during this test");
    },
    () => false,
  );
  app.addHook("onClose", async () => {
    events.push("ledger closed");
  });
  await app.ready();
  await exchangeEntered.promise;
  const closed = app.close();
  try {
    await monitoringClose.promise;
    releaseReceipt.resolve();
    await closed;
    expect(events).toEqual([
      "terminal persisted",
      "terminal acknowledged",
      "ledger closed",
    ]);
  } finally {
    releaseReceipt.resolve();
    await closed;
  }
});

it("acknowledges terminal native evidence only after storage has committed it", async () => {
  const f = fixture([row("final")]);
  const committed = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const acknowledged = Promise.withResolvers<void>();
  const terminalId = randomUUID();
  const off = {
    state: "off",
    samples: [],
    terminalId,
    ooms: [{ observedAtMs: 1100 }],
  } as const;
  f.store.recordResult.mockImplementationOnce(async () => {
    writing.resolve();
    await committed.promise;
  });
  const exchange = vi.fn(async (_row, _enabled, ack) => {
    if (ack === terminalId) {
      acknowledged.resolve();
      return { state: "off", samples: [] } as const;
    }
    return { ...off, samples: [], ooms: [...off.ooms] };
  });
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false, digest: null }),
    f.access,
    exchange,
    f.failed,
  );
  try {
    await writing.promise;
    expect(exchange).toHaveBeenCalledTimes(1);
    committed.resolve();
    await acknowledged.promise;
    expect(exchange).toHaveBeenLastCalledWith(
      expect.anything(),
      false,
      terminalId,
    );
  } finally {
    committed.resolve();
    await service.close();
  }
});

it.each([
  ["HTTP 503", new RuntimeAgentResponseError(503)],
  ["a rotated bearer token", new RuntimeAgentResponseError(401)],
  ["TLS credential rejection", new RuntimeAgentTransportError(false)],
  [
    "a bad receipt clock",
    new Error("Runtime profile clock bounds are inconsistent"),
  ],
])(
  "keeps a returning Runtime eligible after %s and stores its next receipt",
  async (_reason, error) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const f = fixture([{ ...row("returning"), live: 0, stopAtMs: 10 }]);
    const exchange = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue({ state: "off", samples: [] });
    f.store.recordResult
      .mockImplementationOnce(async () => first.resolve())
      .mockImplementationOnce(async () => second.resolve());
    const service = new LeaseMonitoringService(
      f.store,
      async () => ({ managed: false }),
      f.access,
      exchange,
      f.failed,
      () => 20,
    );
    try {
      await first.promise;
      expect(f.store.recordResult.mock.calls[0]).toEqual([
        expect.objectContaining({ leaseId: "returning" }),
        { state: "stopping", samples: [] },
        20,
        true,
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      await second.promise;
      expect(exchange).toHaveBeenCalledTimes(2);
    } finally {
      await service.close();
      vi.useRealTimers();
    }
  },
);

it("reserves space for an established collector while lifecycle calls hang on two Runtime nodes", async () => {
  const paused = Promise.withResolvers<void>();
  const occupied = Promise.withResolvers<void>();
  const renewed = Promise.withResolvers<void>();
  const delayed: LeaseProfileRow[] = [
    row("a1", "a"),
    row("a2", "a"),
    row("b1", "b"),
    row("b2", "b"),
  ].map((entry) => ({ ...entry, state: "starting" }));
  const healthy = row("established", "healthy");
  let coldCalls = 0;
  const f = fixture([...delayed, healthy]);
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false }),
    f.access,
    async ({ leaseId }) => {
      if (leaseId === healthy.leaseId) {
        renewed.resolve();
      } else {
        if (++coldCalls === 3) occupied.resolve();
        await paused.promise;
      }
      return { state: "running", samples: [] };
    },
    f.failed,
  );
  try {
    await Promise.all([occupied.promise, renewed.promise]);
    expect(coldCalls).toBe(3);
    expect(f.failed).not.toHaveBeenCalled();
  } finally {
    paused.resolve();
    await service.close();
  }
});

it("keeps an established collector polling on the Runtime shared with hung cold starts", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const paused = Promise.withResolvers<void>();
  const firstCold = Promise.withResolvers<void>();
  const coldA: LeaseProfileRow = { ...row("cold-a"), state: "starting" };
  const coldB: LeaseProfileRow = { ...row("cold-b"), state: "starting" };
  const healthy = row("established");
  const calls: string[] = [];
  const f = fixture([coldA, coldB, healthy]);
  const service = new LeaseMonitoringService(
    f.store,
    async () => ({ managed: false }),
    f.access,
    async ({ leaseId }) => {
      calls.push(leaseId);
      if (leaseId !== healthy.leaseId) {
        firstCold.resolve();
        await paused.promise;
      }
      return { state: "running", samples: [] };
    },
    f.failed,
  );
  try {
    await firstCold.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(
      calls.filter((id) => id === healthy.leaseId).length,
    ).toBeGreaterThanOrEqual(2);
    expect(calls).toContain(coldA.leaseId);
    expect(calls).not.toContain(coldB.leaseId);
  } finally {
    paused.resolve();
    await service.close();
    vi.useRealTimers();
  }
});
