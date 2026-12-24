// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { PlugSelector, SmartPlugs } from "./SmartPlugs.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("saves discovery scope before scanning and keeps the selected provider's native fields", async () => {
  const inventory = new HitchletClient("https://controller.test").admin
    .inventory;
  const docker = ["172.30.0.0/16"];
  const siteId = "local";
  const list = {
    providers: [
      { id: "first", name: "A", credential: { hint: "32 位十六进制" } },
      { id: "second", name: "B", credential: null },
    ],
    plugs: [],
    sites: [siteId],
    canChange: false,
    bindingId: null,
  };
  vi.spyOn(inventory, "smartPlugs").mockResolvedValue(list);
  const auto = {
    siteId,
    subnets: null,
    effectiveSubnets: docker,
    detectedSubnets: docker,
    routedSubnets: [],
  };
  vi.spyOn(inventory, "plugScanSettings").mockResolvedValue(auto);
  const save = vi
    .spyOn(inventory, "updatePlugScanSettings")
    .mockImplementation(async ({ subnets }) => ({
      ...auto,
      subnets,
      effectiveSubnets: subnets ?? docker,
      routedSubnets: subnets ?? [],
    }));
  const scan = vi.spyOn(inventory, "discoverPlugs").mockResolvedValue({
    paths: 2,
    candidates: ["first", "second"].map((provider) => ({
      provider,
      deviceId: "switch-a",
      address: "192.0.2.99",
      sources: ["lan"],
    })),
  });
  const register = vi.spyOn(inventory, "registerPlug").mockResolvedValue(list);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
  const field = () =>
    host.querySelector<HTMLInputElement>('[aria-label="扫描网段"]')!;
  const enter = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field(), value);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await act(async () =>
      root.render(<SmartPlugs inventory={inventory} disabled={false} />),
    );
    expect(field().value).toBe(docker[0]);
    await enter("192.0.2.2/35");
    expect(button("保存并扫描").disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
    await enter("192.0.2.0/24，198.51.100.0/24");
    await act(async () => button("保存并扫描").click());
    expect(save).toHaveBeenCalledWith({
      siteId,
      subnets: ["192.0.2.0/24", "198.51.100.0/24"],
    });
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(
      scan.mock.invocationCallOrder[0]!,
    );
    expect(host.querySelectorAll(".plug-record")).toHaveLength(2);
    await act(async () =>
      host
        .querySelectorAll<HTMLButtonElement>(".plug-record button")[1]!
        .click(),
    );
    expect(host.querySelector('input[name="token"]')).toBeNull();
    await act(async () => button("保存").click());
    expect(register).toHaveBeenCalledWith({
      siteId,
      provider: "second",
      deviceId: "switch-a",
      address: "192.0.2.99",
    });
    await act(async () => button("恢复自动").click());
    expect(save).toHaveBeenLastCalledWith({ siteId, subnets: null });
    expect(field().value).toBe(docker[0]);
    expect(host.querySelectorAll(".plug-record")).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("edits a plug without resending an unchanged name", async () => {
  const inventory = new HitchletClient("https://controller.test").admin
    .inventory;
  const plug = {
    peripheralId: "plug-1",
    siteId: "local",
    provider: "xiaomi",
    deviceId: "switch-a",
    name: "旧名",
    model: "cuco.plug.v3",
    metered: true,
    address: "192.0.2.10",
    credential: false,
    status: "verified" as const,
    on: true,
    watts: 4,
    lastSeen: 1000,
    machineId: null,
    machineName: null,
    bindingId: null,
    pendingOperationId: null,
    selectable: false,
  };
  const list = {
    providers: [{ id: "xiaomi", name: "小米", credential: null }],
    plugs: [plug],
    sites: ["local"],
    canChange: false,
    bindingId: null,
  };
  vi.spyOn(inventory, "smartPlugs").mockResolvedValue(list);
  vi.spyOn(inventory, "plugScanSettings").mockResolvedValue({
    siteId: "local",
    subnets: null,
    effectiveSubnets: ["192.0.2.0/24"],
    detectedSubnets: ["192.0.2.0/24"],
    routedSubnets: [],
  });
  const edit = vi.spyOn(inventory, "editPlug").mockResolvedValue(list);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
  try {
    await act(async () =>
      root.render(<SmartPlugs inventory={inventory} disabled={false} />),
    );
    await act(async () => button("编辑").click());
    await act(async () => button("保存").click());
    expect(edit).toHaveBeenCalledExactlyOnceWith("plug-1", {});
    await act(async () => button("编辑").click());
    const input = host.querySelector<HTMLInputElement>('input[name="name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "新名");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("保存").click());
    expect(edit).toHaveBeenLastCalledWith("plug-1", { name: "新名" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});

it("binds and unbinds with the observed binding id", async () => {
  const inventory = new HitchletClient("https://controller.test").admin
    .inventory;
  const plug = {
    peripheralId: "plug-1",
    siteId: "local",
    provider: "xiaomi",
    deviceId: "switch-a",
    name: "书房插座",
    model: "cuco.plug.v3",
    metered: true,
    address: "192.0.2.10",
    credential: false,
    status: "verified" as const,
    on: true,
    watts: 4,
    lastSeen: 1000,
    machineId: null,
    machineName: null,
    bindingId: null,
    pendingOperationId: null,
    selectable: true,
  };
  const unbound = {
    providers: [{ id: "xiaomi", name: "小米", credential: null }],
    plugs: [plug],
    sites: ["local"],
    canChange: true,
    bindingId: null,
  };
  const bound = {
    ...unbound,
    bindingId: "bind-1",
    plugs: [
      {
        ...plug,
        machineId: "machine-1",
        machineName: "Ubuntu QA",
        bindingId: "bind-1",
      },
    ],
  };
  vi.spyOn(inventory, "smartPlugs").mockResolvedValue(unbound);
  const bind = vi
    .spyOn(inventory, "bindPlug")
    .mockResolvedValueOnce(bound)
    .mockResolvedValueOnce(unbound);
  const changed = vi.fn().mockResolvedValue(undefined);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const select = () =>
    host.querySelector<HTMLSelectElement>(".plug-selector select")!;
  const choose = (value: string) =>
    act(async () => {
      select().value = value;
      select().dispatchEvent(new Event("change", { bubbles: true }));
    });
  try {
    await act(async () =>
      root.render(
        <PlugSelector
          inventory={inventory}
          machineId="machine-1"
          disabled={false}
          onChange={changed}
        />,
      ),
    );
    await choose("plug-1");
    expect(bind).toHaveBeenLastCalledWith("machine-1", {
      peripheralId: "plug-1",
      expectedBindingId: null,
    });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(select().value).toBe("plug-1");
    await choose("");
    expect(bind).toHaveBeenLastCalledWith("machine-1", {
      peripheralId: null,
      expectedBindingId: "bind-1",
    });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(select().value).toBe("");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  }
});
