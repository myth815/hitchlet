import React from "react";
import type { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import {
  managementError,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";

const provider = { tart: "Tart", hyperv: "Hyper-V" };
const channelLabel = {
  offline: "设备服务未连接",
  driver_unavailable: "设备服务尚未加载 VM 驱动",
};

export function VmDeviceTransportPanel({
  client,
  machineId,
  connected,
  onChanged,
  onUnauthorized,
}: {
  readonly client: HitchletClient;
  readonly machineId: string;
  readonly connected: boolean;
  readonly onChanged: () => Promise<void>;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}) {
  const load = React.useCallback(
    () =>
      client.admin.inventory
        .vmDeviceTransports(machineId)
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, machineId, onUnauthorized],
  );
  const { data, error: readError, refresh } = useManagementRead(load);
  const [switching, setSwitching] = React.useState<string | null>(null);
  const [error, setError] = React.useState("");
  const [selectedDevices, setSelectedDevices] = React.useState<
    Record<string, string>
  >({});

  async function switchTransport(connectionId: string, enrollmentId?: string) {
    setSwitching(connectionId);
    setError("");
    try {
      if (enrollmentId)
        await client.admin.inventory.adoptVmDeviceTransport(
          connectionId,
          machineId,
          enrollmentId,
        );
      else
        await client.admin.inventory.switchVmDeviceTransport(
          connectionId,
          machineId,
        );
      await onChanged();
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      await refresh();
      setSwitching(null);
    }
  }

  if (!data?.length && !readError) return null;
  return (
    <section className="admin-card" aria-label="虚拟化引擎连接">
      <h3>虚拟化引擎连接</h3>
      {data?.some((connection) => connection.transport === "http") ? (
        <p className="muted">
          切换前先停止旧 HTTP Runtime，避免两个进程同时写入本机账本。
        </p>
      ) : null}
      <ul>
        {data?.map(
          ({
            connectionId,
            name,
            backendKind,
            transport,
            channel,
            adoptableDevices,
            cleanupOnly,
            retired,
            sshHandoff,
          }) => {
            const selected = adoptableDevices?.find(
              (device) => device.enrollmentId === selectedDevices[connectionId],
            );
            const actionReady =
              adoptableDevices === undefined
                ? channel === "ready"
                : selected?.channel === "ready";
            return (
              <li key={connectionId}>
                <span>
                  {name} · {provider[backendKind]} ·{" "}
                  {retired
                    ? "已退役"
                    : cleanupOnly
                      ? transport === "device"
                        ? "已连接旧资源回收"
                        : "旧资源待回收"
                      : transport === "device"
                        ? "设备通道"
                        : "HTTP Runtime"}
                </span>{" "}
                {sshHandoff ? (
                  <span>
                    ·{" "}
                    {
                      {
                        waiting: "旧 SSH 授权待清理",
                        completed: "旧 SSH 登记已清理",
                        preserved: "旧 SSH 授权已解除，本机账号已保留",
                        manual_cleanup:
                          "旧 SSH 授权已归档，请在目标机运行兜底清理命令",
                      }[sshHandoff]
                    }
                  </span>
                ) : null}
                {adoptableDevices === undefined && channel !== "ready" ? (
                  <span>· {channelLabel[channel]} </span>
                ) : null}
                {adoptableDevices?.length ? (
                  <label>
                    Go 设备
                    <select
                      value={selectedDevices[connectionId] ?? ""}
                      onChange={(event) =>
                        setSelectedDevices({
                          ...selectedDevices,
                          [connectionId]: event.currentTarget.value,
                        })
                      }
                    >
                      <option value="">选择本机的 Go 设备登记</option>
                      {adoptableDevices.map((device) => (
                        <option
                          key={device.enrollmentId}
                          value={device.enrollmentId}
                          disabled={device.channel !== "ready"}
                        >
                          {device.name} · {device.machineId.slice(0, 8)}
                          {device.channel === "ready"
                            ? ""
                            : " · " + channelLabel[device.channel]}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : adoptableDevices ? (
                  <span>· 暂无可接管的 Go 设备 </span>
                ) : null}
                {(transport !== "device" || retired) &&
                (adoptableDevices === undefined ||
                  adoptableDevices.length > 0) ? (
                  <button
                    type="button"
                    disabled={!connected || switching !== null || !actionReady}
                    onClick={() =>
                      void switchTransport(connectionId, selected?.enrollmentId)
                    }
                  >
                    {switching === connectionId
                      ? cleanupOnly
                        ? "正在核对归属…"
                        : "正在切换…"
                      : retired
                        ? "重新接入"
                        : cleanupOnly
                          ? "接续回收"
                          : adoptableDevices
                            ? "接管并切换"
                            : "切换到设备通道"}
                  </button>
                ) : null}
              </li>
            );
          },
        )}
      </ul>
      {error || readError ? <p role="alert">{error || readError}</p> : null}
    </section>
  );
}
