// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { DeviceBudgetSettings } from "./DeviceBudgetSettings.js";
import type { TopologyMachine } from "./resource-topology-model.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const amounts = { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 };

function machineView(
  id: string,
  patch: Partial<TopologyMachine> = {},
): TopologyMachine {
  return {
    machineId: id,
    name: "Ubuntu QA",
    source: "local",
    cloudAccountId: null,
    usageMode: "shared",
    admission: "enabled",
    version: 1,
    humanPresence: "unknown",
    deviceBindingRequired: false,
    deviceEnrollmentId: null,
    budget: {},
    available: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
    capacity: amounts,
    systemReserve: amounts,
    physicalUsage: {
      cpuMillis: 0,
      memoryMiB: 0,
      scratchMiB: 0,
    },
    workloadUsage: {
      cpuMillis: 0,
      memoryMiB: 0,
      scratchMiB: 0,
    },
    holds: [],
    dependencyTree: [],
    canAdmitTenants: true,
    disabledReasons: [],
    nodes: [],
    ...patch,
  };
}

it("shows the local budget validation message without calling the API", async () => {
  const client = new HitchletClient("https://controller.test");
  const update = vi.spyOn(client.admin, "updateMachineBudget");
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <DeviceBudgetSettings
          client={client}
          machine={machineView("machine-1")}
          connected
          onRefresh={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    const cpu = host.querySelector<HTMLInputElement>(
      'input[name="maximum.cpuMillis"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(cpu, "100");
      cpu.dispatchEvent(new Event("input", { bubbles: true }));
      host
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    expect(update).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "请为该组填全三个非负整数，或取消整组上限。",
    );
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("saves the shared budget with the observed version and preserves limits", async () => {
  const client = new HitchletClient("https://controller.test");
  const maximum = { cpuMillis: 2000, memoryMiB: 2048, scratchMiB: 0 };
  const attendedMaximum = {
    cpuMillis: 1000,
    memoryMiB: 1024,
    scratchMiB: 0,
  };
  const systemReserve = { cpuMillis: 100, memoryMiB: 200, scratchMiB: 0 };
  const machine = machineView("machine-1", {
    version: 7,
    budget: { maximum, attendedMaximum, blockWhileInUse: true },
    systemReserve,
  });
  const update = vi
    .spyOn(client.admin, "updateMachineBudget")
    .mockResolvedValue({
      machineId: machine.machineId,
      version: 8,
      budget: { maximum, attendedMaximum, blockWhileInUse: false },
      systemReserve,
    });
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <DeviceBudgetSettings
          client={client}
          machine={machine}
          connected
          onRefresh={onRefresh}
        />,
      ),
    );
    const memory = host.querySelector<HTMLInputElement>(
      'input[name="maximum.memoryMiB"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(memory, "4096");
      memory.dispatchEvent(new Event("input", { bubbles: true }));
      host
        .querySelector<HTMLInputElement>('input[name="blockWhileInUse"]')!
        .click();
    });
    await act(async () => {
      host
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
    });
    expect(update).toHaveBeenCalledExactlyOnceWith(machine.machineId, {
      expectedVersion: 7,
      budget: {
        maximum: { ...maximum, memoryMiB: 4096 },
        attendedMaximum,
        blockWhileInUse: false,
      },
      systemReserve,
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("offers only unused enrolled devices and binds the selected enrollment", async () => {
  const client = new HitchletClient("https://controller.test");
  const target = machineView("machine-1", {
    deviceBindingRequired: true,
  });
  const candidate = machineView("machine-2", {
    deviceEnrollmentId: "enr-1",
  });
  const inUse = machineView("machine-3", {
    deviceEnrollmentId: "enr-2",
    nodes: [
      {
        id: "node-1",
        name: "Docker",
        admission: "enabled",
        observedHealth: "healthy",
        poolId: "machine-3",
        parentAllocationId: null,
        dependencies: [],
        version: 1,
        canAdmit: true,
        disabledReasons: [],
        available: { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 },
      },
    ],
  });
  vi.spyOn(client.admin, "machines").mockResolvedValue([
    target,
    candidate,
    inUse,
  ]);
  const bind = vi
    .spyOn(client.admin, "bindMachineDevice")
    .mockResolvedValue(undefined);
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
  try {
    await act(async () =>
      root.render(
        <DeviceBudgetSettings
          client={client}
          machine={target}
          connected
          onRefresh={onRefresh}
        />,
      ),
    );
    await act(async () => button("选择已登记的 Go 设备").click());
    const select = host.querySelector<HTMLSelectElement>(
      'select[aria-label="Go 设备"]',
    )!;
    expect([...select.options].map((option) => option.value)).toEqual([
      "",
      "enr-1",
    ]);
    await act(async () => {
      select.value = "enr-1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button("接回原账本").click());
    expect(bind).toHaveBeenCalledExactlyOnceWith(target.machineId, "enr-1");
    expect(onRefresh).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});
