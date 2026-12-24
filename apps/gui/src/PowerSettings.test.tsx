// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { PowerHistory, PowerSettingsPanel } from "./PowerSettings.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("starts a power history line at the first sample and splits on missing samples", async () => {
  const client = new HitchletClient("https://controller.test");
  const samples = vi
    .spyOn(client.admin.inventory, "powerSamples")
    .mockResolvedValue([
      { atMs: 1000, watts: 10 },
      { atMs: 2000, watts: 20 },
      { atMs: 35000, watts: 15 },
      { atMs: 36000, watts: null },
    ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <PowerHistory client={client} id="machine-1" windowMs={300000} />,
      ),
    );
    expect(samples).toHaveBeenCalledWith("machine-1", 5);
    const path = host.querySelector("path")?.getAttribute("d") ?? "";
    expect(path).toMatch(/^M/);
    expect(path.match(/M/g)).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("surfaces a device power observation failure in the settings panel", async () => {
  const client = new HitchletClient("https://controller.test");
  const inventory = client.admin.inventory;
  vi.spyOn(inventory, "powerSettings").mockResolvedValue({
    preference: "regular",
    energySaving: false,
    idleMinutes: 30,
    graceMinutes: 5,
    wol: null,
    acRecoveryFallback: null,
    reportedAcRecovery: null,
    wolOptions: [],
  });
  vi.spyOn(inventory, "devicePower").mockRejectedValue(
    new Error("devicePower read failed"),
  );
  vi.spyOn(inventory, "smartPlugs").mockResolvedValue({
    providers: [],
    plugs: [],
    sites: ["local"],
    canChange: false,
    bindingId: null,
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <PowerSettingsPanel
          client={client}
          machineId="machine-1"
          disabled={false}
          onRefresh={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "读取或输入校验失败",
    );
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});
