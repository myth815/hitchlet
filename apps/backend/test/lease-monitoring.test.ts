import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { registerLeaseMonitoringRoutes } from "../src/entrypoints/http/lease-monitoring-routes.js";
import type { LeaseAccessContext } from "@hitchlet/contracts/lease-access";
import { type LeaseMonitoring } from "@hitchlet/contracts/lease-monitoring";
import {
  RuntimeAgentResponseError,
  RuntimeAgentTransportError,
} from "@hitchlet/runtime-client";
import type {
  LeaseMonitoringProfile,
  LeaseMonitoringTarget,
} from "@hitchlet/maintenance";
import type { AllocationPowerTarget } from "@hitchlet/power-control";
import { expect, it, vi } from "vitest";
import { DockerLeaseProfile } from "../src/bootstrap/providers/runtime/docker-profile.js";
import { LeaseMonitoringService } from "../src/workflows/manage-environment/lease-monitoring.js";

const target: LeaseMonitoringTarget = {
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
): LeaseMonitoringProfile {
  return {
    ...target,
    runtimeIdentityId,
    leaseId,
    ticketId: leaseId,
    sessionId: "session",
    openedAtMs: 10,
    enabled: true,
    live: true,
    restartPending: false,
    stopAtMs: null,
    intervalSeconds: 1,
    retentionDays: 7,
    state: "running",
    cursorStream: null,
    cursorSequence: null,
    cursorClockOffset: null,
    lastSampleAtMs: null,
    eventsReadThroughMs: null,
  };
}

function fixture(rows: LeaseMonitoringProfile[] = []) {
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
      recordResult: vi.fn(async (_row: LeaseMonitoringProfile) => {}),
      prune: vi.fn(async () => {}),
    },
    failed: vi.fn(),
  };
}

it("replays native Docker events after an events failure even when samples advance", async () => {
  let now = 1_900_000_000_000;
  const skew = 6_000;
  const eventAt = now - skew - 4_000;
  const start = now - skew - 60_000;
  const source = row("lease");
  source.openedAtMs = now - 30_000;
  source.lastSampleAtMs = now - 5_000;
  source.eventsReadThroughMs = now - skew - 5_000;
  const allocation: AllocationPowerTarget = {
    identity: {
      ...target,
      installationId: "controller",
      operationId: "operation",
      controlVersion: 1,
      purpose: "tenant",
    },
    engineId: "engine",
    nativeIds: [target.containerId],
    contractHash: "frozen",
    machineId: "host",
    nodeId: target.nodeId,
    revisionId: target.connectionRevisionId,
    controllerEpoch: 1,
    provider: "docker",
    config: "{}",
    observed: "running",
    affected: 1,
    protection: false,
    parent: null,
  };
  const labels = {
    "io.hitchlet.purpose": "tenant",
    "io.hitchlet.installation": "controller",
    "io.hitchlet.allocation": target.allocationId,
    "io.hitchlet.runtime": target.runtimeIdentityId,
    "io.hitchlet.operation": "operation",
    "io.hitchlet.contract": "frozen",
    "io.hitchlet.generation": "1",
  };
  let retry = false;
  const events = vi.fn((since: number, until: number) => {
    expect(until).toBe(now - skew);
    if (!retry) return new Response(null, { status: 503 });
    const event =
      since <= eventAt && eventAt <= until
        ? `{"timeNano":${BigInt(eventAt) * 1_000_000n},"Actor":{"ID":"${target.containerId}"},"Action":"oom"}\n`
        : "";
    return new Response(event);
  });
  const profiler = new DockerLeaseProfile(
    { target: async () => allocation },
    {
      forDeviceRevision: async () => ({
        async send({ path }) {
          if (path === "info")
            return Response.json({
              ID: "engine",
              SystemTime: new Date(now - skew).toISOString(),
            });
          if (path.endsWith("/json"))
            return Response.json({
              Id: target.containerId,
              Config: { Labels: labels },
              State: {
                Running: true,
                StartedAt: new Date(start).toISOString(),
              },
            });
          if (path.includes("/stats"))
            return Response.json({
              read: new Date(now - skew).toISOString(),
              memory_stats: { usage: 256 },
            });
          const query = new URL(path, "http://docker.invalid/").searchParams;
          return events(
            Math.round(Number(query.get("since")) * 1000),
            Math.round(Number(query.get("until")) * 1000),
          );
        },
      }),
    },
    () => now,
  );
  const first = await profiler.sample(source, true);
  expect(first.samples).toHaveLength(1);
  expect(first.eventsReadThroughMs).toBeUndefined();
  expect(first.ooms).toBeUndefined();
  retry = true;
  now += 5_000;
  const second = await profiler.sample(
    {
      ...source,
      lastSampleAtMs: first.samples[0]!.sample.observedAtMs,
      cursorStream: first.samples[0]!.streamId,
      cursorSequence: first.samples[0]!.sequence,
    },
    true,
  );
  expect(events.mock.calls.map(([since]) => since)).toEqual([
    source.eventsReadThroughMs - 2_000,
    source.eventsReadThroughMs - 2_000,
  ]);
  expect(second).toMatchObject({
    eventsReadThroughMs: now - skew,
    eventClockOffsetMs: skew,
    ooms: [{ observedAtMs: eventAt, nanoRemainder: 0 }],
    samples: [{ sequence: 2 }],
  });
});

it("keeps healthy leases polling while another lease on the same Runtime is hung", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const blocked = Promise.withResolvers<void>();
  const hungEntered = Promise.withResolvers<void>();
  const firstHealthy = Promise.withResolvers<void>();
  const secondHealthy = Promise.withResolvers<void>();
  const f = fixture([row("slow"), row("healthy")]);
  const resolve = async () => true;
  let healthChecks = 0;
  f.store.recordResult.mockImplementation(async (entry) => {
    if (entry.leaseId !== "healthy") return;
    if (++healthChecks === 1) firstHealthy.resolve();
    if (healthChecks === 2) secondHealthy.resolve();
  });
  const exchange = vi.fn(async (entry: LeaseMonitoringProfile) => {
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
  const exchange = vi.fn(
    async (entry: LeaseMonitoringProfile, enabled: boolean) => {
      if (entry.leaseId === "queued") {
        processed.resolve();
        return { state: "off" as const, samples: [] };
      }
      if (++active === 4) occupied.resolve();
      await release.promise;
      active--;
      return { state: "running" as const, samples: [] };
    },
  );
  const service = new LeaseMonitoringService(
    f.store,
    async () => false,
    f.access,
    exchange,
    f.failed,
  );
  try {
    await occupied.promise;
    expect(exchange).toHaveBeenCalledTimes(4);
    queued.enabled = false;
    queued.state = "stopping";
    release.resolve();
    await processed.promise;
    expect(exchange).toHaveBeenCalledWith(queued, false);
  } finally {
    release.resolve();
    await service.close();
  }
});

it("uses the current collector capability to advertise and enable monitoring", async () => {
  const f = fixture();
  const resolve = vi
    .fn<(target: LeaseMonitoringTarget) => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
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
    ).rejects.toMatchObject({ code: "execution_mode_unsupported" });
    expect(f.store.configure).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(2);
    f.store.profileTarget.mockResolvedValue({
      ...target,
      generation: 2,
      leaseId: "lease",
    });
    await expect(service.view("ticket", "owner")).resolves.toMatchObject({
      available: true,
    });
    await expect(
      service.configure("ticket", "owner", settings),
    ).resolves.toMatchObject({ available: true });
    expect(f.store.configure).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls.map(([entry]) => entry.generation)).toEqual([
      1, 1, 2, 2, 2,
    ]);

    resolve.mockResolvedValue(false);
    await expect(
      service.configure("ticket", "owner", { ...settings, enabled: false }),
    ).resolves.toMatchObject({ available: false });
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
    async () => false,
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
    async () => false,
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
    async () => false,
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
    async () => false,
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
    const f = fixture([{ ...row("returning"), live: false, stopAtMs: 10 }]);
    const exchange = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue({ state: "off", samples: [] });
    f.store.recordResult
      .mockImplementationOnce(async () => first.resolve())
      .mockImplementationOnce(async () => second.resolve());
    const service = new LeaseMonitoringService(
      f.store,
      async () => false,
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
  const delayed: LeaseMonitoringProfile[] = [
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
    async () => false,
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
  const coldA: LeaseMonitoringProfile = {
    ...row("cold-a"),
    state: "starting",
  };
  const coldB: LeaseMonitoringProfile = {
    ...row("cold-b"),
    state: "starting",
  };
  const healthy = row("established");
  const calls: string[] = [];
  const f = fixture([coldA, coldB, healthy]);
  const service = new LeaseMonitoringService(
    f.store,
    async () => false,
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
