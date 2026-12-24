// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HitchletClient } from "@hitchlet/sdk";
import { VmDeviceTransportPanel } from "./VmDeviceTransportPanel.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each(["switch", "adopt", "recover"] as const)(
  "selects the ready runtime and reads the persisted transport (%s)",
  async (mode) => {
    const adopt = mode === "adopt";
    const recover = mode === "recover";
    const machineId = "00000000-0000-4000-8000-000000000001";
    const connectionId = "00000000-0000-4000-8000-000000000002";
    const unavailableId = "00000000-0000-4000-8000-000000000003";
    const connectionRevisionId = "00000000-0000-4000-8000-000000000004";
    const adoptEnrollmentId = "00000000-0000-4000-8000-000000000005";
    const deviceMachineId = "00000000-0000-4000-8000-000000000006";
    const operations: unknown[] = [];
    let transport = recover ? "pending" : "http";
    const client = new HitchletClient("http://fixture.invalid", {
      auth: { kind: "bearer", token: "test" },
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (init?.method === "POST") {
          operations.push({ path, body: JSON.parse(String(init.body)) });
          transport = "device";
          return Response.json({ connectionRevisionId });
        }
        expect(path).toBe(
          "/v1/machines/" + machineId + "/vm-device-transports",
        );
        return Response.json([
          {
            connectionId,
            name: "工作室",
            backendKind: "tart",
            transport,
            ...(recover ? { cleanupOnly: true } : {}),
            channel: adopt && transport === "http" ? "offline" : "ready",
            ...(adopt && transport === "http"
              ? {
                  adoptableDevices: [
                    {
                      enrollmentId: adoptEnrollmentId,
                      machineId: deviceMachineId,
                      name: "新登记的 Go 设备",
                      channel: "ready",
                    },
                  ],
                }
              : {}),
          },
          {
            connectionId: unavailableId,
            name: "备份运行时",
            backendKind: "tart",
            transport: "http",
            channel: "driver_unavailable",
          },
        ]);
      },
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onChanged = vi.fn(async () => {});
    try {
      await act(async () => {
        root.render(
          <VmDeviceTransportPanel
            client={client}
            machineId={machineId}
            connected={true}
            onChanged={onChanged}
            onUnauthorized={vi.fn()}
          />,
        );
      });
      const [ready, unavailable] = host.querySelectorAll("button");
      expect(host.textContent).toContain(
        recover
          ? "工作室 · Tart · 旧资源待回收"
          : "工作室 · Tart · HTTP Runtime",
      );
      if (recover) expect(ready?.textContent).toBe("接续回收");
      expect(unavailable?.disabled).toBe(true);
      expect(host.textContent).toContain("设备服务尚未加载 VM 驱动");
      if (adopt) {
        expect(ready?.disabled).toBe(true);
        const selection = host.querySelector("select");
        await act(async () => {
          if (!selection) throw new Error("Missing device selector");
          selection.value = adoptEnrollmentId;
          selection.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      expect(ready?.disabled).toBe(false);
      await act(async () => ready?.click());
      expect(operations).toEqual([
        {
          path:
            "/v1/provider-connections/" + connectionId + "/device-transport",
          body: { machineId, ...(adopt ? { adoptEnrollmentId } : {}) },
        },
      ]);
      expect(onChanged).toHaveBeenCalledOnce();
      expect(host.textContent).toContain(
        recover
          ? "工作室 · Tart · 已连接旧资源回收"
          : "工作室 · Tart · 设备通道",
      );
      expect(
        [...host.querySelectorAll("button")].map((button) => button.disabled),
      ).toEqual([true]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);
