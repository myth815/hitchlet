import { expect, it } from "vitest";
import {
  RuntimeSystemProfileSampleSchema,
  supportsSystemProfile,
} from "../src/lease-monitoring.js";

const boot = "00000000-0000-4000-8000-000000000001";

it("selects the dedicated Linux Runtime release from the Registry", () => {
  const platforms = [{ os: "linux", architecture: "arm64" }];
  expect(supportsSystemProfile({ name: "system-profile", platforms })).toBe(
    true,
  );
  expect(supportsSystemProfile({ name: "profile", platforms })).toBe(false);
  expect(
    supportsSystemProfile({
      name: "system-profile",
      platforms: [{ os: "darwin", architecture: "arm64" }],
    }),
  ).toBe(false);
});

it("keeps whole-system counters and process identity in different Profile samples", () => {
  const system = {
    identity: boot,
    uptimeMs: 100,
    sample: {
      observedAtMs: 50,
      memoryLimitBytes: 8192,
      networkRxBytes: 2048,
    },
  };
  const daemon = {
    ...system,
    identity: boot + "/23/11",
    pid: 23,
    sample: { observedAtMs: 50, memoryBytes: 4096 },
  };
  expect(RuntimeSystemProfileSampleSchema.safeParse(system).success).toBe(true);
  expect(RuntimeSystemProfileSampleSchema.safeParse(daemon).success).toBe(true);
  expect(
    RuntimeSystemProfileSampleSchema.safeParse({ ...system, pid: 23 }).success,
  ).toBe(false);
  expect(
    RuntimeSystemProfileSampleSchema.safeParse({ ...daemon, pid: 24 }).success,
  ).toBe(false);
  expect(
    RuntimeSystemProfileSampleSchema.safeParse({
      ...daemon,
      sample: system.sample,
    }).success,
  ).toBe(false);
});
