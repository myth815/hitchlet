import { expect, it } from "vitest";
import {
  WolInterfacesSchema,
  PowerSettingsViewSchema,
  PowerSettingsSchema,
  PowerSettingsUpdateSchema,
  DevicePowerRequestSchema,
  PowerSamplesSchema,
  PlugInputSchema,
} from "../src/admin.js";
it("keeps standby, idle and login grace independent and rejects retired settings", () => {
  expect(PowerSettingsSchema.parse({})).toEqual({
    preference: "regular",
    energySaving: false,
    idleMinutes: 30,
    graceMinutes: 5,
    wol: null,
    acRecoveryFallback: null,
  });
  expect(
    PowerSettingsSchema.parse({ preference: "standby", graceMinutes: 0 })
      .energySaving,
  ).toBe(false);
  for (const change of [
    { dryRun: true },
    { acAutoStart: true },
    { acRecoveryFallback: "S0" },
    { reportedAcRecovery: "always" },
    { idleMinutes: 0 },
    { graceMinutes: -1 },
    { powerOnly: true },
    { wol: { macAddress: "missing", broadcastAddress: "255.255.255.255" } },
  ])
    expect(PowerSettingsUpdateSchema.safeParse(change).success).toBe(false);
  expect(
    DevicePowerRequestSchema.safeParse({ action: "shutdown", force: true })
      .success,
  ).toBe(false);
});
it("accepts a token only on input and distinguishes missing power from zero watts", () => {
  const plug = {
    deviceId: "123",
    address: "192.0.2.2",
    token: "ab".repeat(16),
  };
  expect(PlugInputSchema.safeParse(plug).success).toBe(true);
  expect(PowerSettingsUpdateSchema.safeParse({ plug }).success).toBe(false);
  expect(PowerSettingsSchema.safeParse({ plug }).success).toBe(false);
  const samples = [
    { atMs: 1, watts: null },
    { atMs: 2, watts: 0 },
  ];
  expect(PowerSamplesSchema.parse(samples)).toEqual(samples);
});

it("separates automatic route intent from observed interfaces and manual overrides", () => {
  const nic = {
    name: "en0",
    address: "192.0.2.5",
    prefix: 24,
    macAddress: "02:01:02:03:04:05",
  };
  expect(WolInterfacesSchema.parse([nic])).toEqual([nic]);
  for (const invalid of [
    { address: "hostname" },
    { macAddress: "abc" },
    { prefix: 31 },
    { prefix: 0 },
    { shutdown: "on" },
  ]) {
    expect(
      WolInterfacesSchema.safeParse([{ ...nic, ...invalid }]).success,
    ).toBe(false);
  }
  const view = PowerSettingsViewSchema.parse({
    wol: { mode: "auto" },
    wolOptions: [{ ...nic, automatic: true, broadcastAddress: "192.0.2.255" }],
  });
  expect(PowerSettingsUpdateSchema.safeParse(view).success).toBe(false);
  expect(
    PowerSettingsUpdateSchema.safeParse({
      wol: { mode: "auto", macAddress: nic.macAddress },
    }).success,
  ).toBe(false);
});
