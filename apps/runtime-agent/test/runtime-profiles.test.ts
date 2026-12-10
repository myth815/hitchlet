import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeLeaseProfile } from "@hitchlet/contracts/lease-monitoring";
import { expect, it, vi } from "vitest";
import { RuntimeProfiles } from "../src/runtime-profiles.js";
import { ProfileTerminalStore } from "../src/profile-terminal-store.js";

const target: RuntimeLeaseProfile = {
  allocationId: randomUUID(),
  installationId: randomUUID(),
  runtimeIdentityId: randomUUID(),
  nativeEngineId: randomUUID(),
  containerId: "1".repeat(64),
  sessionId: randomUUID(),
  generation: 1,
  openedAtMs: 500,
  intervalSeconds: 5,
  enabled: true,
};

it("uses one collector, replays only unacknowledged samples, and revokes a stopped generation", async () => {
  let now = 1_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const open = vi.fn(async (_stream: string) => {});
  const effects = {
    start: open,
    readOoms: async () => [],
    isRunning: async () => true,
  };
  const [a, b] = await Promise.all([
    profiles.reconcile(target, effects),
    profiles.reconcile({ ...target, intervalSeconds: 2 }, effects),
  ]);
  expect(a.state).toBe("starting");
  expect(b.state).toBe("starting");
  expect(open).toHaveBeenCalledTimes(1);
  const session = open.mock.calls[0]![0];
  const report = {
    session,
    sequence: 0,
    sample: { observedAtMs: now, memoryBytes: 42 },
  };
  expect(
    profiles.report(target.allocationId, target.generation, report),
  ).toEqual({ intervalSeconds: 2 });
  profiles.report(target.allocationId, target.generation, report);
  const batch = await profiles.reconcile(
    { ...target, intervalSeconds: 2 },
    effects,
  );
  expect(batch.samples).toEqual([
    { streamId: session, sequence: 0, sample: report.sample },
  ]);
  expect(batch.state).toBe("running");
  const acknowledged = await profiles.reconcile(
    { ...target, cursor: batch.cursor! },
    effects,
  );
  expect(acknowledged.samples).toEqual([]);
  expect(profiles.report(target.allocationId, 2, report)).toEqual({
    stop: true,
  });
  now++;
  const stopped = await profiles.reconcile(
    { ...target, enabled: false },
    effects,
  );
  expect(stopped.state).toBe("off");
  expect(
    profiles.report(target.allocationId, target.generation, report),
  ).toEqual({ stop: true });
});

it("replays final batches through lost responses and only reports off after the last cursor", async () => {
  let now = 1_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const open = vi.fn(async (_stream: string) => {});
  const event = { observedAtMs: 6_000, exitCode: 137 };
  const effects = {
    start: open,
    readOoms: async () => [event],
    isRunning: async () => false,
  };
  await profiles.reconcile(target, effects);
  const session = open.mock.calls[0]![0];
  const sample = { observedAtMs: 1_500, memoryBytes: 795_000_000 };
  for (let sequence = 0; sequence <= 120; sequence++)
    profiles.report(target.allocationId, 1, { session, sequence, sample });
  now = 10_000;
  const first = await profiles.reconcile(target, effects);
  expect(first).toMatchObject({
    state: "stopping",
    ooms: [event],
    cursor: { streamId: session, sequence: 119 },
  });
  expect(first.samples).toHaveLength(120);
  expect(await profiles.reconcile(target, effects)).toEqual(first);
  const last = await profiles.reconcile(
    { ...target, cursor: first.cursor! },
    effects,
  );
  expect(last).toMatchObject({
    state: "stopping",
    cursor: { streamId: session, sequence: 120 },
    samples: [{ streamId: session, sequence: 120, sample }],
  });
  expect(
    await profiles.reconcile({ ...target, cursor: first.cursor! }, effects),
  ).toEqual(last);
  const final = { ...target, cursor: last.cursor! };
  for (let retry = 0; retry < 2; retry++) {
    expect(await profiles.reconcile(final, effects)).toEqual({
      state: "off",
      ooms: [event],
      samples: [],
      runtimeNowMs: now,
    });
  }
  expect(open).toHaveBeenCalledTimes(1);
  expect(
    profiles.report(target.allocationId, 1, { session, sequence: 121 }),
  ).toEqual({ stop: true });
});

it("reads and retains Docker OOM events even while the collector continues to report", async () => {
  let now = 10_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const open = vi.fn(async (_stream: string) => {});
  const readOoms = vi.fn(
    async (_since: number) =>
      [] as { observedAtMs: number; exitCode?: number }[],
  );
  const effects = {
    start: open,
    readOoms,
    isRunning: vi.fn(async () => true),
  };
  const input = { ...target, openedAtMs: 2_500, controllerNowMs: 3_000 };
  await profiles.reconcile(input, effects);
  const session = open.mock.calls[0]![0];
  const childOom = { observedAtMs: 12_000 };
  const terminalOom = { observedAtMs: 15_000, exitCode: 137 };
  readOoms.mockResolvedValueOnce([childOom]);
  for (let sequence = 0; sequence < 5; sequence++) {
    now += 1_000;
    expect(
      profiles.report(target.allocationId, 1, {
        session,
        sequence,
        sample: { observedAtMs: now },
      }),
    ).toEqual({ intervalSeconds: 5 });
    await profiles.reconcile(input, effects);
  }
  expect(readOoms.mock.calls).toEqual([[0], [9_500]]);
  expect(await profiles.reconcile(input, effects)).toMatchObject({
    state: "running",
    ooms: [childOom],
    runtimeNowMs: now,
  });
  readOoms.mockResolvedValueOnce([childOom, terminalOom]);
  now += 5_000;
  profiles.report(target.allocationId, 1, { session, sequence: 5 });
  expect(await profiles.reconcile(input, effects)).toMatchObject({
    state: "running",
    ooms: [childOom, terminalOom],
  });
  expect(effects.isRunning).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledTimes(1);
});

it("retains two precise Docker OOM events in one millisecond through replay", async () => {
  let now = 10_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const input = { ...target, openedAtMs: now, controllerNowMs: now };
  const a = { observedAtMs: now + 500, nanoRemainder: 123 };
  const b = { observedAtMs: now + 500, nanoRemainder: 124, exitCode: 137 };
  const reads = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([a, b]);
  const effects = {
    start: async () => {},
    readOoms: reads,
    isRunning: async () => true,
  };
  await profiles.reconcile(input, effects, true);
  now += 5000;
  const terminal = await profiles.reconcile(
    { ...input, enabled: false },
    effects,
    true,
  );
  expect(terminal.ooms).toEqual([
    { ...a, sampleClockMs: a.observedAtMs },
    { ...b, sampleClockMs: b.observedAtMs },
  ]);
  expect(
    (await profiles.reconcile({ ...input, enabled: false }, effects, true))
      .ooms,
  ).toEqual(terminal.ooms);
});

it("starts the first-heartbeat window after a cold tool mount and process launch", async () => {
  let now = 1_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const open = vi.fn(async (): Promise<void> => {
    now += 12_000;
  });
  const effects = {
    start: open,
    readOoms: async () => [],
    isRunning: async () => true,
  };
  expect(await profiles.reconcile(target, effects)).toMatchObject({
    state: "starting",
  });
  now += 500;
  expect(await profiles.reconcile(target, effects)).toMatchObject({
    state: "starting",
  });
  expect(open).toHaveBeenCalledTimes(1);
  now += 7_500;
  await profiles.reconcile(target, effects);
  expect(open).toHaveBeenCalledTimes(2);
});

it.each(["success", "failure"])(
  "commits the terminal OOM when native release wins before a delayed startup %s",
  async (outcome) => {
    let now = 10_000;
    const profiles = new RuntimeProfiles(
      () => now,
      () => now,
    );
    const started = Promise.withResolvers<string>();
    const startup = Promise.withResolvers<void>();
    const event = { observedAtMs: now + 100, exitCode: 137 };
    const input = { ...target, openedAtMs: now, controllerNowMs: now };
    const effects = {
      start: vi.fn(async (streamId: string) => {
        started.resolve(streamId);
        await startup.promise;
      }),
      isRunning: vi.fn(async () => true),
      readOoms: async () => [event],
    };
    const opening = profiles.reconcile(input, effects, true);
    const streamId = await started.promise;
    now += 200;
    profiles.close(input.allocationId, input.generation);
    if (outcome === "success") startup.resolve();
    else startup.reject(new Error("Docker exec response was lost"));

    await expect(opening).resolves.toMatchObject({
      state: "off",
      terminalId: expect.any(String),
      ooms: [event],
    });
    expect(effects.start).toHaveBeenCalledTimes(1);
    expect(effects.isRunning).not.toHaveBeenCalled();
    expect(
      profiles.report(input.allocationId, input.generation, {
        session: streamId,
        sequence: 0,
      }),
    ).toEqual({ stop: true });
  },
);

it.each(["running", "error"])(
  "does not start a replacement after release during a stale running check (%s)",
  async (outcome) => {
    let now = 10_000;
    const profiles = new RuntimeProfiles(
      () => now,
      () => now,
    );
    const checked = Promise.withResolvers<void>();
    const status = Promise.withResolvers<boolean>();
    const event = { observedAtMs: now + 7_000, exitCode: 137 };
    const input = { ...target, openedAtMs: now, controllerNowMs: now };
    const effects = {
      start: vi.fn(async () => {}),
      isRunning: vi.fn(() => {
        checked.resolve();
        return status.promise;
      }),
      readOoms: async () => (now >= event.observedAtMs ? [event] : []),
    };
    await profiles.reconcile(input, effects, true);
    now += 9_000;
    const polling = profiles.reconcile(
      { ...input, controllerNowMs: now },
      effects,
      true,
    );
    await checked.promise;
    profiles.close(input.allocationId, input.generation);
    if (outcome === "running") status.resolve(true);
    else status.reject(new Error("Docker inspect response was lost"));

    await expect(polling).resolves.toMatchObject({
      state: "off",
      terminalId: expect.any(String),
      ooms: [event],
    });
    expect(effects.start).toHaveBeenCalledTimes(1);
  },
);

it("drains buffered data instead of reporting running when release wins during OOM readback", async () => {
  let now = 10_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const event = { observedAtMs: now + 3_000, exitCode: 137 };
  const input = { ...target, openedAtMs: now, controllerNowMs: now };
  const effects = {
    start: vi.fn(async (_streamId: string) => {}),
    isRunning: vi.fn(async () => true),
    readOoms: vi.fn(async () => {
      if (now < event.observedAtMs) return [];
      reading.resolve();
      await ready.promise;
      return [event];
    }),
  };
  await profiles.reconcile(input, effects, true);
  const streamId = effects.start.mock.calls[0]![0];
  now += 1_000;
  profiles.report(input.allocationId, input.generation, {
    session: streamId,
    sequence: 0,
    sample: { observedAtMs: now, memoryBytes: 1024 },
  });
  now += 4_000;
  const polling = profiles.reconcile(
    { ...input, controllerNowMs: now },
    effects,
    true,
  );
  await reading.promise;
  profiles.close(input.allocationId, input.generation);
  ready.resolve();

  const draining = await polling;
  expect(draining).toMatchObject({
    state: "stopping",
    cursor: { streamId, sequence: 0 },
    ooms: [event],
  });
  await expect(
    profiles.reconcile(
      { ...input, controllerNowMs: now, cursor: draining.cursor! },
      effects,
      true,
    ),
  ).resolves.toMatchObject({
    state: "off",
    samples: [],
    terminalId: expect.any(String),
  });
});

it("uses monotonic intake timestamps and expires the collector after 30 seconds across wall-clock steps", async () => {
  let wall = 100_000;
  let elapsed = 0;
  const profiles = new RuntimeProfiles(
    () => wall,
    () => elapsed,
  );
  const open = vi.fn(async (_stream: string) => {});
  const effects = {
    start: open,
    readOoms: async () => [],
    isRunning: async () => true,
  };
  const input = { ...target, controllerNowMs: wall, openedAtMs: wall };
  await profiles.reconcile(input, effects);
  const session = open.mock.calls[0]![0];
  const report = (sequence: number, sample = true) =>
    profiles.report(target.allocationId, 1, {
      session,
      sequence,
      ...(sample
        ? { sample: { observedAtMs: wall, cpuUsageMicros: sequence * 100_000 } }
        : {}),
    });
  for (const [sequence, monotonic, timestamp] of [
    [0, 1_000, 101_000],
    [1, 2_000, 95_000],
    [2, 3_000, 96_000],
  ]) {
    elapsed = monotonic!;
    wall = timestamp!;
    report(sequence!);
  }
  const receipt = await profiles.reconcile(input, effects);
  expect(receipt.sampleClockMs).toBe(103_000);
  expect(receipt.runtimeNowMs).toBe(96_000);
  expect(receipt.samples.map(({ sample }) => sample.observedAtMs)).toEqual([
    101_000, 102_000, 103_000,
  ]);
  wall -= 60_000;
  elapsed = 32_999;
  expect(report(3, false)).toEqual({ intervalSeconds: 5 });
  elapsed = 33_000;
  expect(report(3, false)).toEqual({ stop: true });
  expect(open).toHaveBeenCalledOnce();
});

it("keeps only pre-return samples across native cleanup, cursor retries and a temporary final OOM read failure", async () => {
  let now = 100_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const open = vi.fn(async (_stream: string) => {});
  const oom = { observedAtMs: 101_000, exitCode: 137 };
  const readOoms = vi
    .fn(async (_since: number) => [] as (typeof oom)[])
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("events temporarily unavailable"))
    .mockResolvedValueOnce([oom]);
  const effects = { start: open, readOoms, isRunning: async () => false };
  const input = { ...target, controllerNowMs: now, openedAtMs: now };
  await profiles.reconcile(input, effects);
  const session = open.mock.calls[0]![0];
  now = 101_000;
  profiles.report(target.allocationId, 1, {
    session,
    sequence: 0,
    sample: { observedAtMs: now },
  });
  now = 103_000;
  profiles.report(target.allocationId, 1, {
    session,
    sequence: 1,
    sample: { observedAtMs: now },
  });
  profiles.close(target.allocationId, 1);
  expect(
    profiles.report(target.allocationId, 1, { session, sequence: 2 }),
  ).toEqual({ stop: true });
  const returned = {
    ...input,
    enabled: false,
    controllerNowMs: now,
    stopAtMs: 102_000,
  };
  const first = await profiles.reconcile(returned, effects);
  expect(first.state).toBe("stopping");
  expect(first.samples.map(({ sequence }) => sequence)).toEqual([0]);
  expect(await profiles.reconcile(returned, effects)).toEqual(first);
  const acknowledged = { ...returned, cursor: first.cursor! };
  const waiting = await profiles.reconcile(acknowledged, effects);
  expect(waiting).toMatchObject({ state: "stopping", samples: [], ooms: [] });
  now += 5_001;
  expect(
    await profiles.reconcile(
      { ...acknowledged, controllerNowMs: now },
      effects,
    ),
  ).toMatchObject({
    state: "off",
    samples: [],
    ooms: [oom],
  });
  expect(readOoms).toHaveBeenCalledTimes(3);
  expect(open).toHaveBeenCalledOnce();
});

it("retries terminal OOM observation even after all final samples are acknowledged", async () => {
  let now = 100_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const open = vi.fn(async (_stream: string) => {});
  const oom = { observedAtMs: 101_000, exitCode: 137 };
  const readOoms = vi
    .fn(async () => [] as (typeof oom)[])
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("temporary"))
    .mockResolvedValueOnce([oom]);
  const effects = {
    start: open,
    readOoms,
    isRunning: async () => false,
  };
  await profiles.reconcile(target, effects);
  const session = open.mock.calls[0]![0];
  now += 1000;
  profiles.report(target.allocationId, 1, {
    session,
    sequence: 0,
    sample: { observedAtMs: now },
  });
  now += 8000;
  const final = await profiles.reconcile(target, effects);
  expect(final).toMatchObject({ state: "stopping", cursor: { sequence: 0 } });
  const input = { ...target, cursor: final.cursor! };
  expect(await profiles.reconcile(input, effects)).toMatchObject({
    state: "stopping",
    samples: [],
  });
  now += 5000;
  expect(await profiles.reconcile(input, effects)).toMatchObject({
    state: "off",
    ooms: [oom],
  });
  expect(readOoms).toHaveBeenCalledTimes(3);
});

it("keeps the capture offset when the guest retries a sample and the return request arrives late", async () => {
  let elapsed = 0;
  const wall = 100_000;
  const profiles = new RuntimeProfiles(
    () => wall + elapsed,
    () => elapsed,
  );
  const open = vi.fn(async (_stream: string) => {});
  const effects = {
    start: open,
    readOoms: async () => [],
    isRunning: async () => true,
  };
  const config = { ...target, openedAtMs: 1_000, controllerNowMs: 1_000 };
  await profiles.reconcile(config, effects);
  const session = open.mock.calls[0]![0];
  elapsed = 5_000;
  profiles.report(target.allocationId, 1, {
    session,
    sequence: 0,
    sampleAgeMs: 4_000,
    sample: { observedAtMs: 101_000, memoryBytes: 42 },
  });
  profiles.report(target.allocationId, 1, {
    session,
    sequence: 1,
    sampleAgeMs: 1_000,
    sample: { observedAtMs: 104_000, memoryBytes: 43 },
  });
  const stopped = {
    ...config,
    enabled: false,
    stopAtMs: 4_000,
    controllerNowMs: 6_200,
  };
  elapsed += 500;
  const first = await profiles.reconcile(stopped, effects);
  expect(first).toMatchObject({
    state: "stopping",
    sampleClockMs: 105_500,
    sampleCenterOffsetMs: -99_000,
    samples: [
      { sequence: 0, sample: { observedAtMs: 101_000, memoryBytes: 42 } },
    ],
  });
  elapsed += 1_000;
  expect(
    (await profiles.reconcile({ ...stopped, controllerNowMs: 7_200 }, effects))
      .samples,
  ).toEqual(first.samples);
  expect(
    (await profiles.reconcile({ ...stopped, cursor: first.cursor! }, effects))
      .state,
  ).toBe("off");
});

it("keeps capture spacing when the local socket delays only one native report", async () => {
  const base = 100_000;
  let elapsed = 0;
  let wall = base;
  const profiles = new RuntimeProfiles(
    () => wall,
    () => elapsed,
  );
  const start = vi.fn(async (_stream: string) => {});
  const effects = {
    start,
    readOoms: async () => [],
    isRunning: async () => true,
  };
  const input = { ...target, openedAtMs: base, controllerNowMs: base };
  await profiles.reconcile(input, effects, true);
  const session = start.mock.calls[0]![0];

  elapsed = 2_800;
  wall = base + elapsed;
  profiles.report(input.allocationId, input.generation, {
    session,
    sequence: 0,
    sampleAgeMs: 0,
    sample: { observedAtMs: base + 1_000, cpuUsageMicros: 1_000_000 },
  });
  elapsed = 3_000;
  wall = base + elapsed;
  profiles.report(input.allocationId, input.generation, {
    session,
    sequence: 1,
    sampleAgeMs: 0,
    sample: { observedAtMs: base + 3_000, cpuUsageMicros: 2_000_000 },
  });
  const live = await profiles.reconcile(
    { ...input, controllerNowMs: wall },
    effects,
    true,
  );
  expect(live.samples.map(({ sample }) => sample.observedAtMs)).toEqual([
    base + 1_000,
    base + 3_000,
  ]);

  elapsed = 6_000;
  wall = base + elapsed - 60_000;
  profiles.report(input.allocationId, input.generation, {
    session,
    sequence: 2,
    sampleAgeMs: 1_000,
    sample: { observedAtMs: base + 5_000, cpuUsageMicros: 3_000_000 },
  });
  const afterStep = await profiles.reconcile(
    { ...input, controllerNowMs: base + elapsed },
    effects,
    true,
  );
  expect(afterStep.samples.at(-1)?.sample.observedAtMs).toBe(base + 5_000);

  elapsed = 10_000;
  wall = base + elapsed - 60_000;
  profiles.report(input.allocationId, input.generation, {
    session,
    sequence: 3,
    sampleAgeMs: 0,
    sample: { observedAtMs: base + 8_500 - 60_000, cpuUsageMicros: 4_000_000 },
  });
  const recovered = await profiles.reconcile(
    { ...input, controllerNowMs: base + elapsed },
    effects,
    true,
  );
  expect(recovered.samples.at(-1)?.sample.observedAtMs).toBe(base + 8_500);
});

it("rebases Docker's query on a backward clock step without importing OOMs from before opt-in", async () => {
  let wall = 100_000;
  let elapsed = 0;
  const profiles = new RuntimeProfiles(
    () => wall,
    () => elapsed,
  );
  const beforeOpen = { observedAtMs: 42_000 };
  const nativeOom = { observedAtMs: 43_000, exitCode: 137 };
  const beforeRewind = { observedAtMs: 102_000, exitCode: 137 };
  const history = [beforeOpen];
  const readOoms = vi.fn(async (since: number, until = wall) => {
    if (since > until)
      throw new Error("Docker rejects an inverted event range");
    return history.filter(
      ({ observedAtMs }) => observedAtMs >= since && observedAtMs <= until,
    );
  });
  const input = { ...target, openedAtMs: wall, controllerNowMs: wall };
  const effects = {
    start: async () => {},
    readOoms,
    isRunning: async () => false,
  };
  await profiles.reconcile(input, effects);
  history.push(beforeRewind, nativeOom);
  elapsed = 10_000;
  wall = 50_000;
  const terminal = await profiles.reconcile(
    { ...input, controllerNowMs: 110_000 },
    effects,
  );
  expect(readOoms.mock.calls).toEqual([[0], [40_000], [100_000, 110_000]]);
  expect(terminal).toMatchObject({
    state: "stopping",
    sampleClockMs: 110_000,
    sampleCenterOffsetMs: 0,
    ooms: [
      { ...nativeOom, sampleClockMs: 103_000 },
      { ...beforeRewind, sampleClockMs: 102_000 },
    ],
  });
});

it("maps unread OOMs around a forward clock jump using the correct epoch", async () => {
  let wall = 100_000;
  let elapsed = 0;
  const profiles = new RuntimeProfiles(
    () => wall,
    () => elapsed,
  );
  const before = { observedAtMs: 102_000, nanoRemainder: 100 };
  const after = { observedAtMs: 168_000, nanoRemainder: 200 };
  const history: (typeof before)[] = [];
  const effects = {
    start: async () => {},
    isRunning: async () => true,
    readOoms: vi.fn(async (since: number, until = wall) =>
      history.filter(
        ({ observedAtMs }) => observedAtMs >= since && observedAtMs <= until,
      ),
    ),
  };
  const request = { ...target, openedAtMs: wall, controllerNowMs: wall };
  await profiles.reconcile(request, effects, true);
  history.push(before, after);
  elapsed = 10_000;
  wall = 170_000;
  const terminal = await profiles.reconcile(
    { ...request, enabled: false, stopAtMs: 110_000, controllerNowMs: 110_000 },
    effects,
    true,
  );
  expect(terminal.state).toBe("off");
  expect(terminal.ooms).toEqual(
    expect.arrayContaining([
      { ...before, sampleClockMs: 102_000 },
      { ...after, sampleClockMs: 108_000 },
    ]),
  );
  expect(terminal.ooms).toHaveLength(2);
});

it("replays terminal OOM evidence until acknowledged even when native history is gone", async () => {
  let now = 1_000;
  const profiles = new RuntimeProfiles(
    () => now,
    () => now,
  );
  const event = { observedAtMs: 1_200, exitCode: 137 };
  const start = vi.fn(async () => {});
  const readOoms = vi
    .fn(async (): Promise<(typeof event)[]> => [])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([event]);
  const effects = { start, readOoms, isRunning: async () => true };
  const input = { ...target, controllerNowMs: now, openedAtMs: now };
  await profiles.reconcile(input, effects, true);
  now += 500;
  const stopped = { ...input, enabled: false, stopAtMs: now };
  const first = await profiles.reconcile(stopped, effects, true);
  expect(first).toMatchObject({ state: "off", ooms: [event] });
  expect(first.terminalId).toBeDefined();
  now += 100;
  const replay = await profiles.reconcile(stopped, effects, true);
  expect(replay).toMatchObject({
    terminalId: first.terminalId,
    ooms: first.ooms,
    sampleReceivedClockMs: now,
  });
  expect(readOoms).toHaveBeenCalledTimes(2);
  await profiles.reconcile(
    { ...stopped, terminalAck: first.terminalId! },
    effects,
    true,
  );
  const obsolete = await profiles.reconcile(stopped, effects, true);
  expect(obsolete).toEqual({ state: "off", samples: [] });
  const lateEnable = await profiles.reconcile(input, effects, true);
  expect(lateEnable).toEqual({ state: "off", samples: [] });
  expect(start).toHaveBeenCalledTimes(1);
});

it("replays a durable terminal OOM after restarting Runtime and reads it until the matching acknowledgement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-profile-receipt-"));
  try {
    let now = 100_000;
    const store = new ProfileTerminalStore(directory);
    const old = new RuntimeProfiles(
      () => now,
      () => now,
      store,
    );
    const input = { ...target, controllerNowMs: now, openedAtMs: now };
    const event = { observedAtMs: now + 300 };
    const readOoms = vi
      .fn(async (): Promise<(typeof event)[]> => [])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([event]);
    const effects = {
      start: async () => {},
      readOoms,
      isRunning: async () => true,
    };
    await old.reconcile(input, effects, true);
    now += 1_000;
    const stopped = { ...input, enabled: false, controllerNowMs: now };
    const terminal = await old.reconcile(stopped, effects, true);
    expect(terminal).toMatchObject({ state: "off", ooms: [event] });
    const recoveredStore = new ProfileTerminalStore(directory);
    const recovered = new RuntimeProfiles(
      () => now,
      () => now,
      recoveredStore,
    );
    const online = vi.fn(async () => {
      throw new Error("Engine unavailable");
    });
    const offline = { ...effects, prepare: online };
    await recovered.reconcile(
      { ...stopped, terminalAck: randomUUID() },
      offline,
      true,
    );
    const replayed = await recovered.reconcile(stopped, offline, true);
    expect(replayed).toMatchObject({
      terminalId: terminal.terminalId,
      ooms: [event],
    });
    expect(readOoms).toHaveBeenCalledTimes(2);
    await recovered.reconcile(
      { ...stopped, terminalAck: replayed.terminalId! },
      offline,
      true,
    );
    const key = `${target.allocationId}/1/${target.sessionId}`;
    const acknowledged = await recoveredStore.read(key);
    expect(acknowledged).toMatchObject({
      acknowledged: true,
      receipt: { state: "off", samples: [], terminalId: replayed.terminalId },
    });
    expect(acknowledged?.receipt.ooms).toBeUndefined();
    const restartedAfterAck = new RuntimeProfiles(
      () => now,
      () => now,
      new ProfileTerminalStore(directory),
    );
    await expect(
      restartedAfterAck.reconcile(input, offline, true),
    ).resolves.toEqual({
      state: "off",
      samples: [],
    });
    await expect(
      restartedAfterAck.reconcile(stopped, offline, true),
    ).resolves.toEqual({
      state: "off",
      samples: [],
    });
    expect(online).not.toHaveBeenCalled();
    now += 60_000;
    await restartedAfterAck.pruneTerminalReceipts();
    expect(await recoveredStore.read(key)).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("replays the native OOM on its original wall time after a different Linux boot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hitchlet-profile-boot-"));
  try {
    let wall = 100_000;
    let monotonic = 10_000;
    const store = new ProfileTerminalStore(directory);
    const first = new RuntimeProfiles(
      () => wall,
      () => monotonic,
      store,
      "first",
    );
    const input = { ...target, openedAtMs: wall, controllerNowMs: wall };
    const event = { observedAtMs: 100_500, exitCode: 137 };
    const readOoms = vi
      .fn(async (): Promise<(typeof event)[]> => [])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([event]);
    const effects = {
      start: async () => {},
      readOoms,
      isRunning: async () => true,
    };
    await first.reconcile(input, effects, true);
    wall += 1_000;
    monotonic += 1_000;
    const stopped = {
      ...input,
      enabled: false,
      stopAtMs: wall,
      controllerNowMs: wall,
    };
    const terminal = await first.reconcile(stopped, effects, true);

    wall += 40_000;
    monotonic = 20_000;
    const restarted = new RuntimeProfiles(
      () => wall,
      () => monotonic,
      store,
      "second",
    );
    const replay = await restarted.reconcile(
      { ...stopped, controllerNowMs: wall },
      effects,
      true,
    );
    expect(replay).toMatchObject({
      terminalId: terminal.terminalId,
      sampleReceivedClockMs: wall,
      sampleClockMs: wall,
      ooms: [{ ...event, sampleClockMs: event.observedAtMs }],
    });
    const key = `${target.allocationId}/${target.generation}/${target.sessionId}`;
    await restarted.pruneTerminalReceipts();
    expect(await store.read(key)).toBeDefined();
    wall += 20_000;
    monotonic += 20_000;
    await restarted.pruneTerminalReceipts();
    expect(await store.read(key)).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("preserves the OOM clock when a collector restarts after a host clock rewind", async () => {
  let wall = 100_000,
    elapsed = 0;
  const profiles = new RuntimeProfiles(
    () => wall,
    () => elapsed,
  );
  const event = { observedAtMs: 102_000 };
  const history: (typeof event)[] = [];
  const effects = {
    start: vi.fn(async () => {}),
    isRunning: async () => true,
    readOoms: async (since: number, until = wall) =>
      history.filter(
        ({ observedAtMs }) => observedAtMs >= since && observedAtMs <= until,
      ),
  };
  const request = {
    ...target,
    openedAtMs: wall - 2_000,
    controllerNowMs: wall,
  };
  await profiles.reconcile(request, effects, true);
  history.push(event);
  elapsed = 9_000;
  wall = 49_000;
  const reply = await profiles.reconcile(
    { ...request, controllerNowMs: 109_000 },
    effects,
    true,
  );
  expect(effects.start).toHaveBeenCalledTimes(2);
  expect(reply).toMatchObject({
    sampleClockMs: 109_000,
    ooms: [{ ...event, sampleClockMs: 102_000 }],
  });
});

it("returns a native OOM during first-request transit even when the workload has already exited", async () => {
  const elapsed = 400,
    wall = 100_000;
  const profiles = new RuntimeProfiles(
    () => wall + elapsed,
    () => elapsed,
  );
  const request = { ...target, openedAtMs: wall, controllerNowMs: wall };
  const event = { observedAtMs: wall + 200 };
  const reply = await profiles.reconcile(
    request,
    {
      start: async () => {
        throw new Error("workload already exited");
      },
      isRunning: async () => false,
      readOoms: async () => [event],
    },
    true,
  );
  expect(reply).toMatchObject({
    state: "off",
    ooms: [{ ...event, sampleClockMs: wall + 200 }],
  });
});

it("revokes the old collector and reopens without waiting for its tool mount", async () => {
  let clock = 100_000;
  const profiles = new RuntimeProfiles(
    () => clock,
    () => clock,
  );
  const start = vi.fn(async (_stream: string) => {});
  const effects = {
    start,
    stop: vi.fn(async () => false),
    isRunning: async () => true,
    readOoms: async () => [],
  };
  const input = { ...target, openedAtMs: clock, controllerNowMs: clock };
  await profiles.reconcile(input, effects, true);
  const oldStream = start.mock.calls[0]![0];
  clock += 500;
  const stopped = { ...input, enabled: false };
  const terminal = await profiles.reconcile(stopped, effects, true);
  expect(terminal).toMatchObject({
    state: "off",
    terminalId: expect.any(String),
  });
  const reopened = { ...input, sessionId: randomUUID(), openedAtMs: clock };
  await expect(
    profiles.reconcile(reopened, effects, true),
  ).resolves.toMatchObject({
    state: "starting",
  });
  const newStream = start.mock.calls[1]![0];
  const report = { sequence: 0, sample: { observedAtMs: clock } };
  expect(
    profiles.report(target.allocationId, target.generation, {
      ...report,
      session: oldStream,
    }),
  ).toEqual({ stop: true });
  expect(
    profiles.report(target.allocationId, target.generation, {
      ...report,
      session: newStream,
    }),
  ).toEqual({
    intervalSeconds: target.intervalSeconds,
  });
  expect(effects.stop).not.toHaveBeenCalled();
});

it("keeps the reopened collector when old requests arrive after acknowledgement", async () => {
  let clock = 100_000;
  const profiles = new RuntimeProfiles(
    () => clock,
    () => clock,
  );
  const start = vi.fn(async (_stream: string) => {});
  const effects = {
    start,
    isRunning: async () => true,
    readOoms: async () => [],
  };
  const input = { ...target, openedAtMs: clock, controllerNowMs: clock };
  await profiles.reconcile(input, effects, true);
  clock += 1_000;
  const stopped = { ...input, enabled: false, controllerNowMs: clock };
  const terminal = await profiles.reconcile(stopped, effects, true);
  await profiles.reconcile(
    { ...stopped, terminalAck: terminal.terminalId! },
    effects,
    true,
  );
  const reopened = { ...input, sessionId: randomUUID(), openedAtMs: clock };
  await profiles.reconcile(reopened, effects, true);

  await expect(profiles.reconcile(input, effects, true)).resolves.toMatchObject(
    { state: "off" },
  );
  await expect(
    profiles.reconcile(stopped, effects, true),
  ).resolves.toMatchObject({
    state: "off",
  });
  const report = { sequence: 0, session: start.mock.calls[1]![0] };
  expect(
    profiles.report(target.allocationId, target.generation, report),
  ).toEqual({
    intervalSeconds: target.intervalSeconds,
  });
  expect(start).toHaveBeenCalledTimes(2);
});

it("revokes the current stream immediately when the received stop cannot reach Docker", async () => {
  const profiles = new RuntimeProfiles(
    () => 100_000,
    () => 100_000,
  );
  const start = vi.fn(async (_stream: string) => {});
  const effects = {
    start,
    isRunning: async () => true,
    readOoms: async () => [],
  };
  await profiles.reconcile(target, effects, true);
  const offline = {
    ...effects,
    prepare: async () => {
      throw new Error("Docker unavailable");
    },
  };
  await expect(
    profiles.reconcile({ ...target, enabled: false }, offline, true),
  ).rejects.toThrow("Docker unavailable");
  await expect(
    profiles.reconcile(target, effects, true),
  ).resolves.toMatchObject({
    state: "stopping",
  });
  expect(start).toHaveBeenCalledTimes(1);
  const report = { sequence: 0, session: start.mock.calls[0]![0] };
  expect(
    profiles.report(target.allocationId, target.generation, report),
  ).toEqual({
    stop: true,
  });
});
