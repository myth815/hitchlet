import { randomUUID } from "node:crypto";
import type { RuntimeLeaseProfile } from "@hitchlet/contracts/lease-monitoring";
import { expect, it, vi } from "vitest";
import { RuntimeProfiles } from "../src/runtime-profiles.js";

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
  const profiles = new RuntimeProfiles(() => now);
  const open = vi.fn(async (_stream: string) => {});
  const close = vi.fn(async () => {});
  const effects = { start: open, stop: close, readOom: async () => undefined };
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
  expect(close).toHaveBeenCalledTimes(1);
  expect(
    profiles.report(target.allocationId, target.generation, report),
  ).toEqual({ stop: true });
});

it("returns the original Docker OOM event after the collector disappears", async () => {
  let now = 1_000;
  const profiles = new RuntimeProfiles(() => now);
  const open = vi.fn(async (_stream: string) => {});
  const event = { observedAtMs: 6_000, exitCode: 137 };
  const effects = {
    start: open,
    stop: async () => {},
    readOom: async () => event,
  };
  await profiles.reconcile(target, effects);
  const session = open.mock.calls[0]![0];
  const sample = { observedAtMs: 1_500, memoryBytes: 795_000_000 };
  profiles.report(target.allocationId, 1, { session, sequence: 0, sample });
  now = 10_000;
  await expect(profiles.reconcile(target, effects)).resolves.toEqual({
    state: "off",
    oom: event,
    samples: [{ streamId: session, sequence: 0, sample }],
  });
  expect(open).toHaveBeenCalledTimes(1);
  expect(
    profiles.report(target.allocationId, 1, { session, sequence: 1 }),
  ).toEqual({ stop: true });
});
