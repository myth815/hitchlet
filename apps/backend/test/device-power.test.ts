import type { PlugAdapter } from "@hitchlet/inventory";
import { expect, it, vi, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "@hitchlet/sqlite";
import { SQLiteEnergyStore } from "@hitchlet/sqlite/maintenance";
import { SQLiteHostEnrollmentStore } from "@hitchlet/sqlite/inventory";
import { PowerSettingsSchema } from "@hitchlet/contracts/admin";
import { MiioNetwork } from "../src/bootstrap/miio-network.js";
import { SmartPlugs } from "../src/bootstrap/smart-plugs.js";
import { testPlug } from "./fixtures/test-plug.js";
import { DevicePower } from "../src/bootstrap/device-power.js";
import { wakePacket } from "../src/bootstrap/power-accessories.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});
const wol = {
  macAddress: "12:34:56:78:90:ab",
  broadcastAddress: "192.168.1.255",
};
const plug = {
  address: "192.168.1.12",
  deviceId: "1234",
};
async function attach(f: Awaited<ReturnType<typeof setup>>, deviceId = "1234") {
  const view = await f.power.plugs.register({
    ...plug,
    deviceId,
    token: "b".repeat(32),
  });
  const peripheralId = view.plugs.find(
    (p) => p.deviceId === deviceId,
  )!.peripheralId;
  return (
    await f.power.plugs.bind(f.id, {
      peripheralId,
      expectedBindingId: (await f.power.view(f.id)).bindingId ?? null,
    })
  ).bindingId!;
}
async function setup(useRelay = false) {
  let now = Date.now(),
    boot = randomUUID(),
    connected = true;
  const dir = await mkdtemp(join(tmpdir(), "hitchlet-energy-"));
  const db = await openStorage(dir);
  cleanup.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  await db.run(
    "INSERT INTO installations(singleton,installation_id,controller_epoch,created_at_ms) VALUES(1,?,1,?)",
    [randomUUID(), now],
  );
  const devices = new SQLiteHostEnrollmentStore(db),
    store = new SQLiteEnergyStore(db);
  const { enrollmentId, state } = await devices.connectDevice(
    randomUUID(),
    "credential",
    {
      name: "test",
      os: "linux",
      version: "24.04",
      cpu: "arm64",
      architecture: "arm64",
      logicalCpu: 2,
      memoryMiB: 1024,
      diskMiB: 1024,
      addresses: [],
      backends: [],
      collectedAt: new Date(now).toISOString(),
    },
    "test",
    now,
    { bootId: boot, presence: "absent" },
  );
  if (state.type !== "state" || !enrollmentId)
    throw new Error("Not registered");
  const id = state.machineId;
  const call = vi
    .fn()
    .mockResolvedValue({ action: "shutdown", state: "accepted" });
  const channels = {
    commandState: (enrollment: string) =>
      connected || enrollment !== enrollmentId
        ? ("ready" as const)
        : ("offline" as const),
    call,
  };
  const meter = {
    state: vi.fn().mockResolvedValue(true),
    set: vi.fn().mockResolvedValue(undefined),
    watts: vi.fn().mockResolvedValue(42.5),
  };
  const secrets = {
    put: vi.fn().mockResolvedValue("secret:" + "a".repeat(32)),
    remove: vi.fn(),
    get: vi.fn().mockResolvedValue("b".repeat(32)),
  };
  const start = vi.fn().mockResolvedValue(undefined);
  const make = () =>
    new DevicePower(
      store,
      channels,
      new SmartPlugs(
        store.plugs,
        [
          useRelay
            ? new MiioNetwork(store.plugs, channels, () => now)
            : testPlug(meter),
        ],
        secrets,
        () => now,
      ),
      () => now,
      start,
    );
  const sync = async (
    presence: "present" | "unknown" | "absent" = "absent",
    reboot = false,
  ) => {
    if (reboot) boot = randomUUID();
    connected = true;
    await devices.syncDevice(enrollmentId, "credential", now, undefined, {
      presence,
      bootId: boot,
    });
  };
  return {
    devices,
    channels,
    report: async (
      wolInterfaces: NonNullable<
        Parameters<typeof devices.syncDevice>[3]
      >["wolInterfaces"],
      acRecovery?: NonNullable<
        Parameters<typeof devices.syncDevice>[3]
      >["acRecovery"],
    ) => {
      await devices.syncDevice(
        enrollmentId,
        "credential",
        ++now,
        {
          name: "test",
          os: "linux",
          version: "24.04",
          architecture: "arm64",
          cpu: "arm64",
          logicalCpu: 2,
          memoryMiB: 1024,
          diskMiB: 1024,
          addresses: [],
          backends: [],
          collectedAt: new Date(now).toISOString(),
          wolInterfaces,
          ...(acRecovery ? { acRecovery } : {}),
        },
        { presence: "absent", bootId: boot },
      );
    },
    id,
    db,
    store,
    call,
    meter,
    make,
    power: make(),
    sync,
    start,
    offline: () => {
      connected = false;
    },
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

async function relayFixture() {
  const f = await setup(true);
  const target = {
    name: "eth0",
    address: "192.168.1.45",
    prefix: 24,
    macAddress: wol.macAddress,
  };
  await f.report([target]);
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ wol: { mode: "auto" } }),
  );
  const add = async (name: string, ip: string, prefix = 24) => {
    const { enrollmentId, state } = await f.devices.connectDevice(
      randomUUID(),
      randomUUID(),
      {
        name,
        os: "macos",
        architecture: "arm64",
        version: "test",
        cpu: "test",
        logicalCpu: 2,
        memoryMiB: 4096,
        diskMiB: 5000,
        addresses: [ip],
        backends: [],
        collectedAt: new Date(f.now()).toISOString(),
        wolInterfaces: [
          {
            name: "en0",
            address: ip,
            prefix,
            macAddress: "02:00:00:00:00:99",
            magic: false,
            shutdown: false,
          },
        ],
      },
      name,
      f.now(),
    );
    if (!enrollmentId || state.type !== "state")
      throw new Error("Missing peer");
    return { id: state.machineId, enrollmentId };
  };
  const sender = await add("Studio", "192.168.1.31");
  await f.db.run("UPDATE machines SET admission='disabled' WHERE id=?", [
    sender.id,
  ]);
  f.offline();
  return { ...f, sender, add };
}

it("selects a single online relay without requiring WOL or admission on the sender", async () => {
  const f = await relayFixture();
  const other = await f.add("energy peer", "192.168.1.48");
  await f.db.run("UPDATE machines SET energy_settings_json=? WHERE id=?", [
    JSON.stringify({ energySaving: true }),
    other.id,
  ]);
  expect((await f.power.settings(f.id)).wolOptions?.[0]?.relayName).toBe(
    "Studio",
  );
  f.call.mockResolvedValueOnce({ state: "sent" });
  expect((await f.power.request(f.id, "wake")).state).toBe("accepted");
  expect(f.call).toHaveBeenCalledTimes(1);
  expect(f.call.mock.calls[0]?.[0]).toBe(f.sender.enrollmentId);
  expect(f.call.mock.calls[0]?.[1]("id")).toEqual({
    type: "device.wol",
    id: "id",
  });
  expect(f.call.mock.calls[0]?.[3].request).toEqual({
    macAddress: wol.macAddress,
    interfaceAddress: "192.168.1.31",
    prefix: 24,
  });
  expect(f.start).not.toHaveBeenCalled();
});
it("omits stale, retired, other-site and overlapping-subnet peers and never selects the target", async () => {
  const f = await relayFixture();
  f.advance(31000);
  const overlap = await f.add("overlap", "192.168.1.149", 25);
  const remote = await f.add("other site", "192.168.1.11");
  await f.db.run("UPDATE machines SET site_id='elsewhere' WHERE id=?", [
    remote.id,
  ]);
  const retired = await f.add("retiring", "192.168.1.12");
  await f.db.run(
    "INSERT INTO host_retirements(machine_id,enrollment_id,host_identity,mode,public_keys_json,secret_refs_json,requested_at_ms) VALUES(?,?,?,'normal','[]','[]',?)",
    [retired.id, retired.enrollmentId, randomUUID(), f.now()],
  );
  await f.add("old agent", "192.168.1.13");
  vi.spyOn(f.channels, "commandState").mockImplementation((id) =>
    id === f.sender.enrollmentId ||
    id === remote.enrollmentId ||
    id === retired.enrollmentId ||
    id === overlap.enrollmentId
      ? "ready"
      : "offline",
  );
  expect(
    (await f.store.wakePeers(f.id, f.now())).map((p) => p.name).sort(),
  ).toEqual(["old agent", "overlap"]);
  expect(
    (await f.power.settings(f.id)).wolOptions?.[0]?.relayName,
  ).toBeUndefined();
  await f.power.request(f.id, "wake");
  expect(f.call).not.toHaveBeenCalled();
  expect(f.start).toHaveBeenCalledExactlyOnceWith(wol);
});
it("keeps an explicit Controller source local", async () => {
  const f = await relayFixture();
  const explicit = { ...wol, interfaceAddress: "192.168.1.15" };
  await f.power.configure(f.id, PowerSettingsSchema.parse({ wol: explicit }));
  await f.power.request(f.id, "wake");
  expect(f.call).not.toHaveBeenCalled();
  expect(f.start).toHaveBeenCalledExactlyOnceWith(explicit);
});
it("falls back only on a pre-send refusal and never retries a missing receipt", async () => {
  const f = await relayFixture();
  f.call.mockResolvedValueOnce({ state: "unavailable" });
  await f.power.request(f.id, "wake");
  expect(f.start).toHaveBeenCalledExactlyOnceWith(wol);
  const lost = await relayFixture();
  await lost.add("second peer", "192.168.1.19");
  lost.call.mockRejectedValueOnce(new Error("connection lost after dispatch"));
  await expect(lost.power.request(lost.id, "wake")).rejects.toMatchObject({
    code: "management_result_unknown",
  });
  await lost.make().tick();
  expect(lost.start).not.toHaveBeenCalled();
  expect(lost.call).toHaveBeenCalledTimes(1);
});

it("recomputes automatic WOL on hello, retains it when offline and keeps explicit routes independent", async () => {
  const f = await setup();
  const policy = PowerSettingsSchema.parse({
    energySaving: true,
    wol: { mode: "auto" },
  });
  await f.power.configure(f.id, policy);
  expect((await f.power.view(f.id)).policyStatus).toBe("no_wake");
  const primary = {
    macAddress: wol.macAddress,
    name: "en0",
    address: "192.168.1.4",
    prefix: 24,
    magic: true,
  };
  const other = {
    ...primary,
    address: "192.168.21.5",
    prefix: 22,
    controlPath: true,
  };
  await f.report([primary, other]);
  expect((await f.power.settings(f.id)).wolOptions?.[0]).toMatchObject({
    automatic: true,
    broadcastAddress: "192.168.23.255",
  });
  await f.report([
    { ...other, controlPath: false },
    { ...primary, controlPath: true },
    { ...primary, address: "192.168.1.9" },
    { ...primary, address: "192.168.2.7", magic: false },
  ]);
  expect((await f.power.view(f.id)).policyStatus).toBe("grace");
  expect((await f.make().settings(f.id)).wol).toEqual({ mode: "auto" });
  f.offline();
  f.advance(31000);
  f.start.mockRejectedValueOnce(new Error("first subnet unreachable"));
  expect((await f.make().request(f.id, "wake")).state).toBe("accepted");
  expect(f.start.mock.calls).toEqual([
    [wol],
    [{ ...wol, broadcastAddress: "192.168.23.255" }],
  ]);
});
it("prefers active S5 Ethernet and never invents a wake route from a disabled driver", async () => {
  const f = await setup();
  const policy = PowerSettingsSchema.parse({ wol: { mode: "auto" } });
  const base = {
    macAddress: wol.macAddress,
    name: "en0",
    address: "192.168.1.4",
    prefix: 24,
  };
  const wifi = {
    ...base,
    macAddress: "22:33:44:55:66:77",
    name: "wifi",
    wireless: true,
    controlPath: true,
    magic: true,
  };
  const asleep = { ...base, shutdown: false, controlPath: true };
  const wired = { ...base, shutdown: true };
  await f.report([wifi, wired]);
  expect((await f.power.configure(f.id, policy)).wolOptions?.[0]?.name).toBe(
    "en0",
  );
  await f.report([wired, wifi]);
  expect((await f.power.settings(f.id)).wolOptions?.[0]?.name).toBe("en0");
  await f.report([asleep]);
  expect((await f.store.read(f.id, f.now())).wakePlan.routes).toEqual([]);
  const explicit = { ...wol, interfaceAddress: "192.0.2.45" };
  await f.power.configure(f.id, { ...policy, wol: explicit });
  await f.report([wifi]);
  expect((await f.store.read(f.id, f.now())).wakePlan.routes).toEqual([
    explicit,
  ]);
  await f.power.configure(f.id, {
    ...policy,
    wol: { ...explicit, disabled: true },
  });
  expect((await f.store.read(f.id, f.now())).wakePlan.routes).toEqual([]);
  await f.power.configure(f.id, { ...policy, wol: null });
  expect((await f.store.read(f.id, f.now())).wakePlan.routes).toEqual([]);
});

it("times grace and idle independently across service restarts without Profile and resets idle on a short login", async () => {
  const f = await setup();
  const settings = await f.power.settings(f.id);
  expect(settings).toMatchObject({
    idleMinutes: 30,
    graceMinutes: 5,
    preference: "regular",
    energySaving: false,
  });
  await f.db.run("UPDATE machines SET usage_mode='shared' WHERE id=?", [f.id]);
  await f.power.configure(f.id, {
    ...settings,
    energySaving: true,
    preference: "standby",
    idleMinutes: 1,
    wol,
  });
  await f.power.tick();
  const initial = await f.power.view(f.id);
  expect(initial.policyStatus).toBe("grace");
  f.advance(270000);
  await f.sync();
  expect((await f.make().view(f.id)).graceUntilMs).toBe(initial.graceUntilMs);
  expect((await f.store.read(f.id, f.now())).idle).toBeNull();
  await f.sync("present");
  expect((await f.power.view(f.id)).protection).toBe("occupied");
  await expect(f.power.request(f.id, "restart")).rejects.toMatchObject({
    code: "conflict",
  });
  await f.sync("unknown");
  await expect(f.power.request(f.id, "shutdown")).rejects.toMatchObject({
    code: "conflict",
  });
  await f.sync();
  await f.power.tick();
  f.advance(22500);
  await f.sync();
  f.advance(22500);
  await f.sync();
  await f.power.tick();
  expect(f.call).not.toHaveBeenCalled();
  f.advance(15001);
  await f.sync();
  await Promise.allSettled([f.power.tick(), f.make().tick()]);
  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call.mock.calls[0]?.[3].request).toEqual({
    action: "shutdown",
    requireVacant: true,
  });
  f.offline();
  f.advance(31000);
  await f.make().tick();
  expect(await f.store.read(f.id, f.now())).toMatchObject({
    reason: "energy",
    lifecycle: "off_expected",
  });
  expect((await f.power.view(f.id)).wake).toBe(true);
  await f.power.request(f.id, "wake");
  expect(f.start).toHaveBeenCalledExactlyOnceWith(wol);
  f.advance(6000);
  await f.sync("absent", true);
  await f.make().tick();
  expect(await f.store.read(f.id, f.now())).toMatchObject({
    reason: null,
    lifecycle: "idle",
    bootSeen: f.now(),
  });
  expect((await f.power.view(f.id)).graceUntilMs).toBe(f.now() + 300000);
});

it("never treats manual shutdown or lost contact as an energy stop and requires a route only for automatic shutdown", async () => {
  const f = await setup();
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ energySaving: true, graceMinutes: 0 }),
  );
  expect(await f.power.view(f.id)).toMatchObject({
    shutdown: true,
    policyStatus: "no_wake",
  });
  await f.power.request(f.id, "shutdown");
  f.offline();
  f.advance(31000);
  await f.power.tick();
  expect((await f.store.read(f.id, f.now())).reason).toBe("manual");
  await f.sync("absent", true);
  f.offline();
  f.advance(31000);
  await f.power.tick();
  expect((await f.store.read(f.id, f.now())).reason).toBeNull();
  expect(f.start).not.toHaveBeenCalled();
  expect(wakePacket(wol.macAddress).toString("hex")).toBe(
    "ff".repeat(6) + "1234567890ab".repeat(16),
  );
});

it("uses firmware before the manual fallback, keeps it offline and clears it on a new unreadable inventory", async () => {
  const f = await setup();
  await attach(f);
  expect(await f.power.settings(f.id)).toMatchObject({
    reportedAcRecovery: null,
    acRecoveryFallback: null,
  });
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
  );
  expect((await f.power.view(f.id)).forceRestart).toBe(true);
  await f.report([], "off");
  await f.sync();
  const view = await f.power.settings(f.id);
  expect(view).toMatchObject({
    reportedAcRecovery: "off",
    acRecoveryFallback: "always",
  });
  expect((await f.power.view(f.id)).forceRestart).toBe(false);
  await f.power.configure(f.id, { ...view, preference: "standby" });
  expect((await f.store.read(f.id, f.now())).settings).not.toHaveProperty(
    "reportedAcRecovery",
  );
  await f.report([], "lastState");
  expect((await f.power.view(f.id)).forceRestart).toBe(true);
  f.offline();
  expect((await f.power.view(f.id)).forceRestart).toBe(false);
  expect((await f.power.settings(f.id)).reportedAcRecovery).toBe("lastState");
  await f.report([]);
  expect((await f.power.settings(f.id)).reportedAcRecovery).toBeNull();
  expect((await f.power.view(f.id)).forceRestart).toBe(true);
  expect(f.meter.set).not.toHaveBeenCalled();
});

it.each(["always", "lastState", "off"] as const)(
  "only promises a cold start with always, otherwise restores the outlet then uses WOL (%s)",
  async (mode) => {
    const f = await setup();
    f.meter.state.mockResolvedValue(false);
    const binding = await attach(f);
    await f.report([], mode);
    f.offline();
    expect((await f.power.view(f.id)).wake).toBe(mode === "always");
    await f.power.configure(f.id, PowerSettingsSchema.parse({ wol }));
    f.meter.set.mockImplementation(async () => {
      f.meter.state.mockResolvedValue(true);
    });
    expect((await f.power.request(f.id, "wake", binding)).state).toBe(
      "accepted",
    );
    expect(f.meter.set.mock.calls).toEqual([[true]]);
    expect(f.start).toHaveBeenCalledTimes(mode === "always" ? 0 : 1);
  },
);

it("reads the original plug after a lost response, restores AC once without recutting and preserves gaps when offline", async () => {
  const f = await setup();
  const settings = await f.power.configure(f.id, {
    ...PowerSettingsSchema.parse({}),
    acRecoveryFallback: "always",
  });
  const binding = await attach(f);
  expect(settings).not.toHaveProperty("plug");
  f.meter.set.mockRejectedValueOnce(new Error("response lost"));
  await expect(
    f.power.request(f.id, "forceRestart", binding),
  ).rejects.toMatchObject({
    code: "management_result_unknown",
  });
  const current = await f.store.read(f.id, f.now());
  expect((await f.store.operation(current.transition!, f.now()))?.stage).toBe(
    "restore",
  );
  await f.power.configure(f.id, { ...settings, preference: "standby" });
  await expect(
    f.power.plugs.bind(f.id, {
      peripheralId: null,
      expectedBindingId: binding,
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  f.offline();
  f.meter.state.mockRejectedValueOnce(new Error("unreachable"));
  await f.make().tick();
  expect((await f.store.read(f.id, f.now())).transition).toBe(
    current.transition,
  );
  f.meter.state.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await f.make().tick();
  expect(f.meter.set.mock.calls).toEqual([[false], [true]]);
  f.advance(20000);
  f.meter.watts.mockRejectedValueOnce(new Error("missing"));
  await f.power.tick();
  expect((await f.power.samples(f.id, 0)).map((x) => x.watts)).toEqual([
    42.5,
    null,
  ]);
  expect(f.meter.set.mock.calls).toEqual([[false], [true]]);
});

it("keeps forced shutdown off and disallows a cycle without AC autostart", async () => {
  const f = await setup();
  await f.power.configure(f.id, {
    ...PowerSettingsSchema.parse({}),
    acRecoveryFallback: null,
  });
  const binding = await attach(f);
  await expect(
    f.power.request(f.id, "forceRestart", binding),
  ).rejects.toMatchObject({
    code: "conflict",
  });
  f.meter.state.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await f.power.request(f.id, "forceShutdown", binding);
  await f.make().tick();
  expect(f.meter.set.mock.calls).toEqual([[false]]);
  expect(await f.store.read(f.id, f.now())).toMatchObject({
    reason: "manual",
    lifecycle: "off_confirmed",
  });
});
it("does not assume responsibility for restoring a plug initially off", async () => {
  const f = await setup();
  await f.power.configure(f.id, {
    ...PowerSettingsSchema.parse({}),
    acRecoveryFallback: "always",
  });
  const binding = await attach(f);
  f.meter.state.mockResolvedValue(false);
  expect((await f.power.request(f.id, "forceRestart", binding)).state).toBe(
    "rejected",
  );
  await f.make().tick();
  expect(f.meter.set).not.toHaveBeenCalled();
  expect((await f.store.read(f.id, f.now())).transition).toBeNull();
});
it("rechecks a shared login during the last plug read before cutting power", async () => {
  const f = await setup();
  await f.db.run("UPDATE machines SET usage_mode='shared' WHERE id=?", [f.id]);
  await f.power.configure(f.id, {
    ...PowerSettingsSchema.parse({}),
    acRecoveryFallback: "always",
  });
  const binding = await attach(f);
  f.meter.state.mockImplementationOnce(async () => {
    await f.sync("present");
    return true;
  });
  expect((await f.power.request(f.id, "forceRestart", binding)).state).toBe(
    "rejected",
  );
  await f.sync();
  await f.make().tick();
  expect(f.meter.set).not.toHaveBeenCalled();
});
it("cancels an unsubmitted policy action when disabled and rejects stale snapshots after a policy change", async () => {
  const f = await setup();
  const settings = await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({
      energySaving: true,
      graceMinutes: 0,
      idleMinutes: 1,
      wol,
    }),
  );
  await f.power.tick();
  for (let step = 0; step < 3; step++) {
    f.advance(20001);
    await f.sync();
  }
  const s = await f.store.read(f.id, f.now());
  expect((await f.power.view(f.id)).policyStatus).toBe("due");
  const id = await f.store.begin(s, "shutdown", "energy");
  await f.power.configure(f.id, { ...settings, energySaving: false });
  await f.make().tick();
  expect(
    (await f.db.get("SELECT state FROM operations WHERE id=?", [id]))?.state,
  ).toBe("cancelled");
  await expect(f.store.begin(s, "shutdown", "energy")).rejects.toMatchObject({
    code: "conflict",
  });
  expect(f.call).not.toHaveBeenCalled();
});

it("restores the original outlet without WOL or AC autostart, waiting for new boot evidence", async () => {
  const f = await setup();
  await f.power.configure(f.id, {
    ...PowerSettingsSchema.parse({}),
    acRecoveryFallback: null,
  });
  const binding = await attach(f);
  f.meter.state.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await f.power.request(f.id, "forceShutdown", binding);
  expect(await f.power.view(f.id)).toMatchObject({
    connected: false,
    wake: false,
    restorePower: true,
  });
  f.meter.state.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await f.power.request(f.id, "restorePower", binding)).toMatchObject({
    state: "accepted",
  });
  expect(f.meter.set.mock.calls).toEqual([[false], [true]]);
  expect(f.start).not.toHaveBeenCalled();
  expect(await f.store.read(f.id, f.now())).toMatchObject({
    online: false,
    lifecycle: "unknown",
    transition: null,
  });
  f.advance(500);
  await f.sync();
  expect((await f.power.view(f.id)).connected).toBe(false);
  await f.sync("absent", true);
  expect(await f.power.view(f.id)).toMatchObject({
    connected: true,
    restorePower: false,
  });
});
it("retains proof across a lost restore response and never repeats the cut", async () => {
  const f = await setup();
  await f.power.configure(f.id, {
    ...PowerSettingsSchema.parse({}),
    acRecoveryFallback: "always",
  });
  const binding = await attach(f);
  f.meter.state.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  f.meter.set
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(Error("response lost"));
  await expect(
    f.power.request(f.id, "forceRestart", binding),
  ).rejects.toThrow();
  await f.make().tick();
  expect(f.meter.set.mock.calls).toEqual([[false], [true]]);
  expect(await f.store.read(f.id, f.now())).toMatchObject({
    online: false,
    transition: null,
  });
  expect(
    await f.db.get(
      "SELECT state FROM operations WHERE step_key='forceRestart'",
    ),
  ).toEqual({ state: "succeeded" });
});

it("allows offline DID-only registration, independent policy changes and WOL, never returns a token", async () => {
  const f = await setup();
  const p = (await f.power.plugs.register({ deviceId: "456", name: "office" }))
    .plugs[0]!;
  expect(p).toMatchObject({ credential: false, status: "pending" });
  const list = await f.power.plugs.register({
    deviceId: "456",
    name: "duplicate",
  });
  expect(list.plugs).toEqual([p]);
  const b = await f.power.plugs.bind(f.id, {
    peripheralId: p.peripheralId,
    expectedBindingId: null,
  });
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ acRecoveryFallback: "always", wol }),
  );
  f.offline();
  expect(await f.power.view(f.id)).toMatchObject({
    restorePower: false,
    forceShutdown: false,
    wake: true,
  });
  await f.power.request(f.id, "wake", b.bindingId);
  expect(f.start).toHaveBeenCalledTimes(1);
  expect(f.meter.set).not.toHaveBeenCalled();
  expect(JSON.stringify(b)).not.toContain("secretRef");
});
it("never redirects a stale power action, sample, removal or change after A to B to A", async () => {
  const f = await setup();
  const first = await attach(f);
  const a = (await f.power.plugs.list()).plugs[0]!;
  const second = await attach(f, "1235");
  await expect(
    f.power.request(f.id, "forceShutdown", first),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    f.power.plugs.bind(f.id, { peripheralId: null, expectedBindingId: first }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await f.power.view(f.id)).bindingId).toBe(second);
  const next = await f.power.plugs.bind(f.id, {
    peripheralId: a.peripheralId,
    expectedBindingId: second,
  });
  expect(next.bindingId).not.toBe(first);
  await expect(
    f.power.plugs.remove(a.peripheralId, first),
  ).rejects.toMatchObject({ code: "conflict" });
  await f.store.recordMeter(f.id, first, f.now(), 42);
  expect(await f.power.samples(f.id, 0)).toEqual([]);
  expect(f.meter.set).not.toHaveBeenCalled();
});
it("does not let a timeout suppress WOL or promise wake from AC autostart on an energized outlet", async () => {
  const f = await setup();
  const b = await attach(f);
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
  );
  f.offline();
  expect((await f.power.view(f.id)).wake).toBe(false);
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ acRecoveryFallback: "always", wol }),
  );
  f.meter.state.mockRejectedValue(Error("timeout"));
  expect((await f.power.request(f.id, "wake", b)).state).toBe("accepted");
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.meter.set).not.toHaveBeenCalled();
});
it("closes only the named lost restore, audits the decision and never restores a revived plug", async () => {
  const f = await setup();
  const binding = await attach(f);
  await f.power.configure(
    f.id,
    PowerSettingsSchema.parse({ acRecoveryFallback: "always" }),
  );
  f.meter.set.mockRejectedValueOnce(Error("lost"));
  await expect(
    f.power.request(f.id, "forceRestart", binding),
  ).rejects.toMatchObject({ code: "management_result_unknown" });
  const plug = (await f.power.plugs.list()).plugs[0]!;
  f.meter.state.mockRejectedValue(Error("permanently offline"));
  f.advance(86400000);
  await f.make().tick();
  await expect(
    f.power.plugs.remove(plug.peripheralId, binding),
  ).rejects.toMatchObject({ code: "conflict" });
  await expect(
    f.power.abandon(plug.peripheralId, binding, randomUUID(), "admin"),
  ).rejects.toMatchObject({ code: "conflict" });
  const closed = await f.power.abandon(
    plug.peripheralId,
    binding,
    plug.pendingOperationId!,
    "admin",
  );
  expect(closed.plugs[0]?.machineId).toBeNull();
  f.meter.state.mockResolvedValue(false);
  await f.make().tick();
  expect(f.meter.set.mock.calls).toEqual([[false]]);
  expect(
    await f.db.get(
      "SELECT actor_id FROM audit_entries WHERE action='power.abandoned'",
    ),
  ).toMatchObject({ actor_id: "admin" });
  expect(await f.store.read(f.id, f.now())).toMatchObject({
    transition: null,
    lifecycle: "unknown",
  });
  expect((await f.power.settings(f.id)).acRecoveryFallback).toBe("always");
});
it("preserves a verified identity across bad replacements and IP drift with independent watt evidence", async () => {
  const f = await setup();
  const binding = await attach(f);
  const p = (await f.power.plugs.list()).plugs[0]!;
  f.meter.state.mockRejectedValueOnce(Error("invalid"));
  await expect(
    f.power.plugs.edit(p.peripheralId, { token: "c".repeat(32) }),
  ).rejects.toMatchObject({ code: "conflict" });
  f.meter.watts.mockRejectedValueOnce(Error("missing"));
  const result = await f.power.plugs.edit(p.peripheralId, {
    address: "192.168.1.77",
  });
  expect(result.plugs[0]).toMatchObject({
    status: "verified",
    on: true,
    watts: null,
    bindingId: binding,
    address: "192.168.1.77",
  });
  f.meter.watts.mockResolvedValue(0);
  expect((await f.power.plugs.refresh(p.peripheralId)).plugs[0]?.watts).toBe(0);
  expect(f.meter.set).not.toHaveBeenCalled();
});

it.each(["normal", "force"])(
  "releases a retired %s host without removing the plug or an active credential",
  async (mode) => {
    const f = await setup();
    await attach(f);
    await f.db.run(
      "INSERT INTO host_retirements(machine_id,enrollment_id,host_identity,mode,public_keys_json,secret_refs_json,requested_at_ms,retired_at_ms) SELECT machine_id,id,host_identity,?,'[]','[]',?,? FROM host_enrollments WHERE machine_id=?",
      [mode, f.now(), f.now(), f.id],
    );
    await f.power.tick();
    expect((await f.power.plugs.list()).plugs[0]).toMatchObject({
      credential: true,
      machineId: null,
    });
    expect(f.meter.set).not.toHaveBeenCalled();
  },
);

it("arbitrates simultaneous exclusive binding and rolls back failed replacements", async () => {
  const f = await setup(),
    other = randomUUID();
  await f.db.run(
    "INSERT INTO machines(id,name,usage_mode,host_os,architecture,created_at_ms) VALUES(?,'other','dedicated','linux','amd64',1)",
    [other],
  );
  const { peripheralId } = (await f.power.plugs.register({ deviceId: "456" }))
    .plugs[0]!;
  const results = await Promise.allSettled(
    [f.id, other].map((id) =>
      f.power.plugs.bind(id, { peripheralId, expectedBindingId: null }),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const bound = (await f.power.plugs.list()).plugs[0]!;
  const loser = bound.machineId === other ? f.id : other;
  const second = (await f.power.plugs.register({ deviceId: "123" })).plugs.find(
    (p) => p.deviceId === "123",
  )!;
  const owned = await f.power.plugs.bind(loser, {
    peripheralId: second.peripheralId,
    expectedBindingId: null,
  });
  expect(
    owned.plugs.find((p) => p.peripheralId === peripheralId)?.selectable,
  ).toBe(false);
  await expect(
    f.power.plugs.bind(loser, {
      peripheralId,
      expectedBindingId: owned.bindingId,
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  expect((await f.power.plugs.list(loser)).bindingId).toBe(owned.bindingId);
});

it("uses only independent peers for a cut, but permits the target to report discovery", async () => {
  const f = await relayFixture();
  await f.sync();
  const peers = await f.store.plugs.peers("local", f.id);
  expect(peers.map((p) => p.id)).toEqual([f.sender.enrollmentId]);
  const all = await f.store.plugs.peers("local", null);
  expect(all).toHaveLength(2);
  const packet = Buffer.alloc(32);
  packet.writeUInt32BE(0x21310020);
  packet.writeUInt32BE(12345, 8);
  f.call.mockImplementation(async (id, _cmd, _signal, options) => {
    if (id === f.sender.enrollmentId) throw Error("peer unavailable");
    return options.decode([
      { address: "192.168.1.52", packet: packet.toString("base64") },
    ]);
  });
  await f.db.run("UPDATE machines SET site_id='isolated'");
  const found = await f.power.plugs.discover("isolated");
  expect(found.candidates).toEqual([
    {
      provider: "xiaomi",
      deviceId: "12345",
      address: "192.168.1.52",
      sources: ["test · eth0"],
    },
  ]);
  expect(f.call.mock.calls).toHaveLength(2);
  for (const call of f.call.mock.calls) {
    const req = call[3].request;
    expect(Object.keys(req).sort()).toEqual([
      "address",
      "interfaceAddress",
      "packet",
    ]);
    expect(Buffer.from(req.packet, "base64").toString("hex")).toBe(
      "21310020" + "ff".repeat(28),
    );
  }
});

it("keeps rediscovery within the selected networks even when the previous result is still cached", async () => {
  const f = await relayFixture();
  await f.sync();
  await f.db.run("UPDATE machines SET site_id='isolated'");
  const packet = Buffer.alloc(32);
  packet.writeUInt32BE(0x21310020);
  packet.writeUInt32BE(12345, 8);
  f.call.mockImplementation(async (_id, _cmd, _signal, options) =>
    options.decode(
      ["192.0.2.90", "192.168.1.51"].map((address) => ({
        address,
        packet: packet.toString("base64"),
      })),
    ),
  );
  const net = new MiioNetwork(f.store.plugs, f.channels, f.now);
  const discover = async () =>
    net.scan(await f.power.plugs.scanSettings("isolated"), undefined, true);
  const first = await discover();
  expect(first.candidates).toMatchObject([{ address: "192.168.1.51" }]);
  expect(await discover()).toEqual(first);
  expect(f.call).toHaveBeenCalledTimes(2);
  await f.power.plugs.configureScan({
    siteId: "isolated",
    subnets: ["192.0.2.0/24"],
  });
  expect(await discover()).toEqual({ paths: 0, candidates: [] });
  expect(f.call).toHaveBeenCalledTimes(2);
  await f.power.plugs.configureScan({ siteId: "isolated", subnets: null });
  expect(await discover()).toEqual(first);
  expect(f.call).toHaveBeenCalledTimes(4);
});

it("isolates native IDs across providers, including rediscovery and a switch without metering", async () => {
  const f = await setup();
  const id = "outlet-42";
  let address = "192.0.2.15",
    fingerprint = "original";
  const meter = testPlug(f.meter);
  const set = vi.fn(),
    state = vi.fn(async () => false);
  const bare: PlugAdapter = {
    provider: { id: "other", name: "其他品牌", credential: null },
    validate() {},
    scan: async () => ({
      paths: 1,
      candidates: [{ deviceId: id, address, sources: ["other LAN"] }],
    }),
    clients: async (target) =>
      target.address === address
        ? [
            {
              identify: async () => ({ model: "switch", fingerprint }),
              state,
              set,
            },
          ]
        : [],
  };
  const plugs = new SmartPlugs(
    f.store.plugs,
    [
      {
        ...bare,
        provider: { ...bare.provider, id: "unreachable" },
        relaySubnets: async () => {
          throw new Error("no relay");
        },
        scan: async () => {
          throw new Error("offline");
        },
      },
      {
        ...meter,
        provider: { ...meter.provider, credential: null },
        scan: async () => ({
          paths: 1,
          candidates: [
            { deviceId: id, address: "192.0.2.7", sources: ["test LAN"] },
          ],
        }),
      },
      bare,
    ],
    undefined,
    f.now,
  );
  await expect(plugs.register({ deviceId: id })).rejects.toMatchObject({
    code: "invalid_request",
  });
  const first = (await plugs.register({ deviceId: id, provider: "test" }))
    .plugs[0]!;
  expect(first).toMatchObject({
    provider: "test",
    model: "test-meter",
    metered: true,
    watts: 42.5,
    on: true,
  });
  const second = (
    await plugs.register({ deviceId: id, provider: "other" })
  ).plugs.find((p) => p.provider === "other")!;
  expect(second).toMatchObject({
    model: "switch",
    metered: false,
    watts: null,
    on: false,
    credential: false,
  });
  expect(second.peripheralId).not.toEqual(first.peripheralId);
  const binding = await plugs.bind(f.id, {
    peripheralId: second.peripheralId,
    expectedBindingId: null,
  });
  address = "192.0.2.88";
  expect(
    (await plugs.discover("local")).candidates.map((c) => c.provider),
  ).toEqual(["test", "other"]);
  const updated = await plugs.list(f.id);
  expect(updated.plugs.find((p) => p.provider === "test")).toEqual({
    ...first,
    selectable: true,
  });
  expect(updated.plugs.find((p) => p.provider === "other")).toMatchObject({
    address,
    bindingId: binding.bindingId,
    peripheralId: second.peripheralId,
  });
  const again = await plugs.register({ provider: "other", deviceId: id });
  expect(again.plugs).toHaveLength(2);
  fingerprint = "replacement";
  state.mockClear();
  const changed = (await plugs.refresh(second.peripheralId)).plugs.find(
    (p) => p.provider === "other",
  );
  expect(changed).toMatchObject({
    status: "mismatch",
    on: null,
    watts: null,
    bindingId: binding.bindingId,
  });
  expect(state).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
  expect(f.meter.set).not.toHaveBeenCalled();
});
