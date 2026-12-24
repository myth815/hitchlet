// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HitchletClient, ResourceNodeState } from "@hitchlet/sdk";
import { DevicePowerControls } from "./DevicePowerControls.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("confirms shutdown, requests restart independently, and offers external wake without claiming offline is off", async () => {
  const client = new HitchletClient("https://controller.test");
  const machine = { machineId: "qa-machine", name: "Ubuntu QA" };
  const read = vi
    .spyOn(client.admin.inventory, "devicePower")
    .mockResolvedValue({
      connected: true,
      shutdown: true,
      restart: true,
      wake: false,
      forceShutdown: false,
      forceRestart: false,
      restorePower: false,
      policyStatus: "disabled",
      protection: null,
      affectedAllocations: 0,
      graceUntilMs: null,
      idleSinceMs: null,
    });
  const request = vi
    .spyOn(client.admin.inventory, "requestDevicePower")
    .mockImplementation(async (_, action) => ({ action, state: "accepted" }));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find(
      (entry) => entry.textContent === label,
    )!;
  const render = (running: boolean, key = "online") =>
    act(async () =>
      root.render(
        <DevicePowerControls
          key={key}
          client={client}
          machine={machine}
          status={
            running
              ? {
                  kind: "host",
                  phase: "running",
                  state: ResourceNodeState.Running,
                }
              : { kind: "host", phase: "device_unreachable", state: null }
          }
          connected
          registered
          allocation={key === "partial"}
          onRefresh={onRefresh}
        />,
      ),
    );
  try {
    await render(true);
    expect(button("关机").getAttribute("aria-checked")).toBe("true");
    await act(async () => button("关机").click());
    expect(confirm).toHaveBeenCalledExactlyOnceWith("确认关闭「Ubuntu QA」？");
    expect(request).not.toHaveBeenCalled();
    confirm.mockReturnValueOnce(true);
    await act(async () => button("关机").click());
    expect(request).toHaveBeenLastCalledWith(machine.machineId, "shutdown");
    expect(button("关机").getAttribute("aria-checked")).toBe("true");
    await act(async () => button("重启").click());
    expect(request).toHaveBeenLastCalledWith(machine.machineId, "restart");
    expect(confirm).toHaveBeenCalledTimes(2);

    read.mockResolvedValue({
      bindingId: "test-binding",
      connected: false,
      shutdown: false,
      restart: false,
      wake: true,
      forceShutdown: false,
      forceRestart: false,
      restorePower: true,
      policyStatus: "disabled",
      protection: null,
      affectedAllocations: 0,
      graceUntilMs: null,
      idleSinceMs: null,
    });
    await render(true, "offline");
    expect(button("关机")).toBeUndefined();
    expect(button("重启").disabled).toBe(true);
    expect(button("唤醒").getAttribute("aria-checked")).toBeNull();
    expect(button("唤醒").getAttribute("aria-label")).toContain(
      "设备服务未连接",
    );
    await act(async () => button("唤醒").click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "wake",
      "machines",
      "test-binding",
    );
    await act(async () => button("恢复供电").click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "restorePower",
      "machines",
      "test-binding",
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    read.mockResolvedValue({
      connected: true,
      shutdown: true,
      restart: false,
      wake: true,
      forceShutdown: true,
      forceRestart: false,
      restorePower: false,
      policyStatus: "partial",
      protection: null,
      affectedAllocations: 1,
      graceUntilMs: null,
      idleSinceMs: null,
    });
    await render(false, "partial");
    expect(button("重启")).toBeUndefined();
    expect(button("恢复供电")).toBeUndefined();
    expect(host.querySelector('[role="switch"]')).toBeNull();
    await act(async () => button("启动已停止的容器").click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "wake",
      "environments",
    );
    confirm.mockReturnValueOnce(true);
    await act(async () => button("停止运行中的容器").click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "shutdown",
      "environments",
    );
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("relies on server capabilities instead of host registration and explains unresolved operations", async () => {
  const client = new HitchletClient("https://controller.test");
  const machine = { machineId: "qa-machine", name: "Ubuntu QA" };
  const read = vi
    .spyOn(client.admin.inventory, "devicePower")
    .mockResolvedValue({
      connected: true,
      shutdown: false,
      restart: false,
      wake: true,
      forceShutdown: false,
      forceRestart: false,
      restorePower: true,
      policyStatus: "disabled",
      protection: null,
      affectedAllocations: 0,
      graceUntilMs: null,
      idleSinceMs: null,
    });
  const request = vi
    .spyOn(client.admin.inventory, "requestDevicePower")
    .mockImplementation(async (_, action) => ({ action, state: "accepted" }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (label: string) =>
    [...host.querySelectorAll("button")].find(
      (entry) => entry.textContent === label,
    )!;
  try {
    await act(async () =>
      root.render(
        <DevicePowerControls
          client={client}
          machine={machine}
          status={{
            kind: "host",
            phase: "powered_off",
            state: ResourceNodeState.Stopped,
          }}
          connected
          registered={false}
          onRefresh={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    expect(read).toHaveBeenCalledWith(machine.machineId, "machines");
    expect(button("唤醒").disabled).toBe(false);
    await act(async () => button("唤醒").click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "wake",
      "machines",
      null,
    );
    await act(async () => button("恢复供电").click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "restorePower",
      "machines",
      null,
    );
    read.mockResolvedValue({
      connected: true,
      shutdown: false,
      restart: false,
      wake: false,
      forceShutdown: false,
      forceRestart: false,
      restorePower: false,
      policyStatus: "review",
      protection: null,
      affectedAllocations: 0,
      graceUntilMs: null,
      idleSinceMs: null,
    });
    await act(async () =>
      root.render(
        <DevicePowerControls
          key="review"
          client={client}
          machine={machine}
          status={{
            kind: "host",
            phase: "running",
            state: ResourceNodeState.Running,
          }}
          connected
          registered
          onRefresh={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    expect(host.textContent).toContain("先前的电源动作尚未查实。");
    expect(host.textContent).not.toContain("当前设备服务不支持电源指令。");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

it("shows a stopped allocation as an off switch ready to wake", async () => {
  const client = new HitchletClient("https://controller.test");
  const machine = { machineId: "allocation-id", name: "Docker 环境" };
  const read = vi
    .spyOn(client.admin.inventory, "devicePower")
    .mockResolvedValue({
      connected: true,
      shutdown: false,
      restart: false,
      wake: true,
      forceShutdown: false,
      forceRestart: false,
      restorePower: false,
      policyStatus: "stopped",
      protection: null,
      affectedAllocations: 0,
      graceUntilMs: null,
      idleSinceMs: null,
    });
  const request = vi
    .spyOn(client.admin.inventory, "requestDevicePower")
    .mockImplementation(async (_, action) => ({ action, state: "accepted" }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <DevicePowerControls
          client={client}
          machine={machine}
          status={{
            kind: "container",
            phase: "stopped",
            state: ResourceNodeState.Stopped,
          }}
          connected
          registered
          allocation
          onRefresh={vi.fn().mockResolvedValue(undefined)}
        />,
      ),
    );
    expect(read).toHaveBeenCalledWith(machine.machineId, "environments");
    const wake = host.querySelector<HTMLButtonElement>(
      '[role="switch"][aria-label^="唤醒"]',
    )!;
    expect(wake.getAttribute("aria-checked")).toBe("false");
    expect(wake.disabled).toBe(false);
    expect(
      wake.querySelector(".switch-track")?.getAttribute("data-unknown"),
    ).toBe("false");
    expect(host.textContent).not.toContain("当前设备服务不支持电源指令。");
    await act(async () => wake.click());
    expect(request).toHaveBeenLastCalledWith(
      machine.machineId,
      "wake",
      "environments",
    );
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});
