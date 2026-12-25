// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { MachineEnginesPanel } from "./MachineEnginesPanel.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const machineId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const nodeId = "00000000-0000-4000-8000-000000000003";
const operationId = "00000000-0000-4000-8000-000000000004";

it("requires the administrator to choose when to restart a shared Hyper-V host", async () => {
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "fixture" },
  });
  const inventory = client.admin.inventory;
  vi.spyOn(inventory, "machineEngines").mockResolvedValue({
    installOptions: [],
    instances: [],
    docker: { operation: null },
    vm: {
      operation: {
        id: operationId,
        provider: "hyperv",
        phase: "restart_required",
        ownership: "managed",
        nodeId: null,
        issue: null,
      },
    },
  });
  const request = vi
    .spyOn(inventory, "requestDevicePower")
    .mockResolvedValue({ action: "restart", state: "accepted" });
  const confirm = vi
    .spyOn(window, "confirm")
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <MachineEnginesPanel
          client={client}
          machineId={machineId}
          usageMode="shared"
          connected
          navigate={vi.fn()}
          onChanged={vi.fn()}
          allowVmSetup
          vmTransport={null}
        />,
      ),
    );
    expect(host.textContent).toContain("等待重启可用");
    await act(async () =>
      host.querySelector<HTMLInputElement>('input[value="docker"]')!.click(),
    );
    expect(host.textContent).not.toContain("Hyper-V");
    expect(host.textContent).not.toContain("安装引擎");
    await act(async () =>
      host.querySelector<HTMLInputElement>('input[value="vm"]')!.click(),
    );
    const button = [...host.querySelectorAll("button")].find(
      (item) => item.textContent === "重启",
    )!;
    await act(async () => button.click());
    expect(request).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(request).toHaveBeenCalledExactlyOnceWith(
      machineId,
      "restart",
      "machines",
      undefined,
      operationId,
    );
  } finally {
    confirm.mockRestore();
    await act(async () => root.unmount());
  }
});

it("dispatches adoption by engine family and skips Docker rows without native identity", async () => {
  const client = new HitchletClient("http://fixture.invalid", {
    auth: { kind: "bearer", token: "fixture" },
  });
  const engines = vi
    .spyOn(client.admin.inventory, "machineEngines")
    .mockResolvedValue({
      installOptions: [],
      docker: { operation: null },
      vm: { operation: null },
      instances: [
        {
          id: "docker:valid",
          provider: "docker",
          name: "Docker",
          version: "29.1.3",
          nativeId: "valid-engine",
          state: "discovered",
          scope: "instance",
          canAdopt: true,
          canUninstall: false,
          nodes: [],
          retirement: null,
        },
        {
          id: "docker:missing",
          provider: "docker",
          name: "Docker missing identity",
          version: null,
          nativeId: null,
          state: "discovered",
          scope: "instance",
          canAdopt: true,
          canUninstall: false,
          nodes: [],
          retirement: null,
        },
        {
          id: "tart:host",
          provider: "tart",
          name: "Tart",
          version: null,
          nativeId: null,
          state: "discovered",
          scope: "instance",
          canAdopt: true,
          canUninstall: false,
          nodes: [],
          retirement: null,
        },
      ],
    });
  const attach = vi
    .spyOn(client.admin.inventory, "attachDeviceDocker")
    .mockResolvedValue({ connectionId, nodeId });
  const prepare = vi
    .spyOn(client.admin.inventory, "prepareVmEngine")
    .mockResolvedValue({
      id: operationId,
      provider: "tart",
      phase: "waiting_for_device",
      ownership: null,
      nodeId: null,
      issue: null,
    });
  const onChanged = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <MachineEnginesPanel
          client={client}
          machineId={machineId}
          usageMode="dedicated"
          connected
          navigate={vi.fn()}
          onChanged={onChanged}
          allowVmSetup
          vmTransport={null}
        />,
      );
    });
    expect(engines).toHaveBeenCalled();
    const dockerRows = [
      ...host.querySelectorAll('[aria-label="Docker Engine"] li'),
    ];
    expect(dockerRows).toHaveLength(2);
    const dockerAdopt = dockerRows[0]?.querySelector<HTMLButtonElement>(
      "button.secondary-button",
    );
    expect(dockerAdopt?.textContent).toBe("接管");
    expect(dockerRows[1]?.querySelector("button")).toBeNull();
    await act(async () => {
      dockerAdopt?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(attach).toHaveBeenCalledExactlyOnceWith(machineId, "valid-engine");
    expect(prepare).not.toHaveBeenCalled();

    const vmTab = host.querySelector<HTMLInputElement>('input[value="vm"]');
    await act(async () => {
      vmTab?.click();
    });
    const vmAdopt = host.querySelector<HTMLButtonElement>(
      '[aria-label="VM Engine"] button.secondary-button',
    );
    expect(vmAdopt?.textContent).toBe("接管");
    await act(async () => {
      vmAdopt?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(prepare).toHaveBeenCalledExactlyOnceWith(machineId);
    expect(attach).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
