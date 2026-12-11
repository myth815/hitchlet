import { expect, it } from "vitest";
import { HitchletClient, parsePlugScanSubnets } from "../src/index.js";
const id = "00000000-0000-4000-8000-000000000001";
it("uses scoped environment actions and never repeats a command after a lost receipt", async () => {
  const requests: string[] = [];
  const admin = new HitchletClient("https://controller.test", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (url, init) => {
      requests.push(String(init?.method) + " " + new URL(String(url)).pathname);
      if (init?.method === "POST") throw new Error("connection lost");
      if (init?.method === "PUT")
        return Response.json({ preference: "standby" });
      return Response.json([
        { atMs: 500, watts: null },
        { atMs: 600, watts: 0 },
      ]);
    },
  }).admin.inventory;
  const settings = await admin.updatePowerSettings(id, {
    preference: "standby",
    energySaving: false,
    graceMinutes: 5,
    idleMinutes: 30,
    wol: null,
    acRecoveryFallback: null,
  });
  expect(settings.preference).toBe("standby");
  expect((await admin.powerSamples(id, 5)).map((x) => x.watts)).toEqual([
    null,
    0,
  ]);
  await expect(
    admin.requestDevicePower(id, "forceRestart", "environments"),
  ).rejects.toThrow();
  expect(requests).toEqual([
    "PUT /v1/machines/" + id + "/power-settings",
    "GET /v1/machines/" + id + "/power-samples",
    "POST /v1/environments/" + id + "/device-power",
  ]);
});

it("reads automatic network choices but only writes the configured mode", async () => {
  const nic = {
    name: "Ethernet",
    address: "10.0.0.12",
    prefix: 23,
    macAddress: "12:34:56:78:90:ab",
    automatic: true,
    broadcastAddress: "10.0.1.255",
  };
  const writes: unknown[] = [];
  const inventory = new HitchletClient("https://controller.test", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (_, init) => {
      if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
      return Response.json({
        wol: { mode: "auto" },
        wolOptions: [nic],
        reportedAcRecovery: "lastState",
      });
    },
  }).admin.inventory;
  const view = await inventory.powerSettings(id);
  expect(view.wolOptions).toEqual([nic]);
  expect(view.reportedAcRecovery).toBe("lastState");
  await inventory.updatePowerSettings(id, { ...view, preference: "standby" });
  expect(writes[0]).not.toHaveProperty("wolOptions");
  expect(writes[0]).not.toHaveProperty("reportedAcRecovery");
  expect(writes[0]).toMatchObject({
    wol: { mode: "auto" },
    preference: "standby",
  });
});

it("reads the discovered scan networks and writes only the requested override or reset", async () => {
  const siteId = "lab & home";
  const writes: unknown[] = [];
  const inventory = new HitchletClient("https://controller.test", {
    auth: { kind: "bearer", token: "test" },
    fetch: async (url, init) => {
      const path = new URL(String(url));
      expect(path.pathname).toBe("/v1/private-cloud/smart-plugs/scan-settings");
      const subnets = init?.body ? JSON.parse(String(init.body)).subnets : null;
      if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
      else expect(path.searchParams.get("siteId")).toBe(siteId);
      return Response.json({
        siteId,
        subnets,
        detectedSubnets: ["10.0.0.0/16"],
        effectiveSubnets: subnets ?? ["10.0.0.0/16"],
        routedSubnets: subnets ?? [],
      });
    },
  }).admin.inventory;
  const view = await inventory.plugScanSettings(siteId);
  expect(view.effectiveSubnets).toEqual(["10.0.0.0/16"]);
  expect(parsePlugScanSubnets("192.0.2.1")).toBeUndefined();
  const subnets = parsePlugScanSubnets("192.0.2.0/24， 198.51.100.0/24")!;
  expect(subnets).toEqual(["192.0.2.0/24", "198.51.100.0/24"]);
  await inventory.updatePlugScanSettings({ siteId, subnets });
  await inventory.updatePlugScanSettings({ siteId, subnets: null });
  expect(writes).toEqual([
    { siteId, subnets },
    { siteId, subnets: null },
  ]);
});
