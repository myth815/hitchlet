import React from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";
import { resourceNodeStatusLabel } from "./resource-node-display.js";
import type { TopologyMachine, TreeEntry } from "./resource-topology-model.js";

type Action = Parameters<
  HitchletClient["admin"]["inventory"]["requestDevicePower"]
>[1];

const labels: Readonly<Record<Action, string>> = {
  shutdown: "关机",
  restart: "重启",
  wake: "唤醒",
  forceShutdown: "强制关机",
  forceRestart: "强制重启",
  restorePower: "恢复供电",
};

export function DevicePowerControls({
  client,
  machine,
  status,
  connected,
  allocation = false,
  onRefresh,
}: {
  readonly client: HitchletClient;
  readonly machine: Pick<TopologyMachine, "machineId" | "name">;
  readonly status: TreeEntry["status"];
  readonly connected: boolean;
  readonly registered: boolean;
  readonly allocation?: boolean;
  readonly onRefresh: () => Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const load = React.useCallback(
    async () =>
      connected
        ? client.admin.inventory.devicePower(
            machine.machineId,
            allocation ? "environments" : "machines",
          )
        : null,
    [client, machine.machineId, connected, allocation],
  );
  const power = useManagementRead(load);
  const can = (action: Action) =>
    connected && !busy && !power.error && power.data?.[action] === true;
  const channelOffline = power.data?.connected === false;
  const running = connected && !channelOffline && status?.phase === "running";
  const off =
    connected &&
    (status?.phase === "powered_off" ||
      status?.phase === "sleeping" ||
      status?.phase === "stopped");
  // The existing host projection owns observed power; a lost socket is only evidence
  // that the guest command cannot be delivered, never proof that the device is off.
  const powerAction =
    !power.data?.shutdown && (power.data?.wake || off) ? "wake" : "shutdown";
  const powerLabel =
    running || off || power.data?.connected || power.data?.wake
      ? labels[powerAction]
      : "电源";
  const observation =
    channelOffline && status?.phase === "running"
      ? "设备服务未连接"
      : resourceNodeStatusLabel(status, connected);

  async function request(action: Action) {
    if (!can(action)) return;
    if (
      action === "shutdown" &&
      !window.confirm("确认关闭「" + machine.name + "」？")
    )
      return;
    if (
      (action === "forceShutdown" || action === "forceRestart") &&
      !window.confirm(
        `确认${labels[action]}「${machine.name}」？这会立即中断运行中的任务，影响 ${power.data?.affectedAllocations ?? 0} 个分配。${allocation ? "" : action === "forceRestart" ? "设备断电后将恢复供电。" : "设备将保持断电。"}`,
      )
    )
      return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const result = allocation
        ? await client.admin.inventory.requestDevicePower(
            machine.machineId,
            action,
            "environments",
          )
        : action === "shutdown" || action === "restart"
          ? await client.admin.inventory.requestDevicePower(
              machine.machineId,
              action,
            )
          : await client.admin.inventory.requestDevicePower(
              machine.machineId,
              action,
              "machines",
              power.data?.bindingId ?? null,
            );
      if (result.state === "accepted")
        setNotice(
          action === "restorePower"
            ? "已请求恢复插座供电，设备上线以同步结果为准。"
            : action === "wake"
              ? "已发出唤醒请求，等待设备上线。"
              : "系统已受理" + labels[action] + "请求。",
        );
      else setError(labels[action] + "请求未被执行方接受。");
      await Promise.all([power.refresh(), onRefresh()]);
    } catch (cause) {
      setError(managementError(cause));
      await power.refresh();
    } finally {
      setBusy(false);
    }
  }

  const feedback = error || power.error;
  if (allocation && !power.data) return null;
  return (
    <>
      {power.data?.policyStatus === "partial" ? (
        <>
          <span className="muted">部分容器已停止</span>
          {(["wake", "shutdown"] as const).map((action) =>
            power.data?.[action] ? (
              <button
                key={action}
                type="button"
                className="secondary-button"
                disabled={!can(action)}
                onClick={() => void request(action)}
              >
                {action === "wake" ? "启动已停止的容器" : "停止运行中的容器"}
              </button>
            ) : null,
          )}
        </>
      ) : allocation && !power.data?.shutdown && !power.data?.wake ? null : (
        <button
          type="button"
          className="secondary-button host-action-switch"
          role={running || off ? "switch" : undefined}
          aria-checked={running || off ? running : undefined}
          aria-label={powerLabel + " · " + observation}
          title={observation}
          disabled={!can(powerAction)}
          onClick={() => void request(powerAction)}
        >
          {powerLabel}
          <span
            className="switch-track"
            data-unknown={!(running || off)}
            aria-hidden="true"
          />
        </button>
      )}
      {allocation && !power.data?.restart ? null : (
        <button
          type="button"
          className="secondary-button"
          disabled={!can("restart")}
          onClick={() => void request("restart")}
        >
          重启
        </button>
      )}
      {power.data?.restorePower && (
        <button
          type="button"
          className="secondary-button"
          disabled={!can("restorePower")}
          onClick={() => void request("restorePower")}
        >
          {labels.restorePower}
        </button>
      )}
      {(["forceShutdown", "forceRestart"] as const).map((action) =>
        power.data?.[action] ? (
          <button
            type="button"
            className="secondary-button danger"
            key={action}
            disabled={!can(action)}
            onClick={() => void request(action)}
          >
            {labels[action]}
          </button>
        ) : null,
      )}
      {power.data &&
      power.data.affectedAllocations > 0 &&
      (power.data.shutdown ||
        power.data.restart ||
        power.data.forceShutdown ||
        power.data.forceRestart) ? (
        <p className="muted host-action-feedback">
          关机或重启会影响 {power.data.affectedAllocations}{" "}
          个分配，租约和容量占用会保留。
        </p>
      ) : null}
      {feedback ? (
        <p className="host-action-feedback" role="alert">
          {feedback}
        </p>
      ) : notice ? (
        <p className="host-action-feedback" role="status">
          {notice}
        </p>
      ) : null}
      {allocation && !power.data?.protection ? null : power.data?.protection ? (
        <p className="muted host-action-feedback">
          {power.data.protection === "occupied"
            ? "有用户尚未注销，暂不支持中断操作。"
            : "无法确认共享设备的登录状态，暂不支持中断操作。"}
        </p>
      ) : power.data?.policyStatus === "review" ? (
        <p className="muted host-action-feedback">先前的电源动作尚未查实。</p>
      ) : power.data?.policyStatus === "transition" ? (
        <p className="muted host-action-feedback">正在确认电源操作结果。</p>
      ) : channelOffline && !power.data?.wake ? (
        <p className="muted host-action-feedback">
          设备服务未连接，尚未配置外部唤醒方式。
        </p>
      ) : power.data?.connected &&
        !power.data.shutdown &&
        !power.data.restart &&
        !power.data.wake &&
        !power.data.forceShutdown &&
        !power.data.forceRestart &&
        !power.data.restorePower ? (
        <p className="muted host-action-feedback">
          当前设备服务不支持电源指令。
        </p>
      ) : null}
    </>
  );
}
