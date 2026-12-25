import React from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";

const resultLabels = {
  detached: "已解除引擎接入",
  removed: "已退役，本机托管安装已移除",
  retained: "已解除接入，本机安装已保留",
  host_retired: "已转交设备反注册流程",
};

/** Retires this engine and continues to read its saved result. */
export function EngineRetirementPanel({
  client,
  nodeId,
  connected,
  verified,
  onChange,
}: {
  readonly client: HitchletClient;
  readonly nodeId: string;
  readonly connected: boolean;
  readonly verified: boolean;
  readonly onChange: () => Promise<void>;
}) {
  const load = React.useCallback(
    () => client.admin.inventory.engineRetirement(nodeId),
    [client, nodeId],
  );
  const state = useManagementRead(load);
  const retirement = state.data;
  const [confirm, setConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const finished = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (retirement?.phase !== "retired" || finished.current === retirement.id)
      return;
    finished.current = retirement.id;
    void onChange();
  }, [retirement, onChange]);

  const retire = async () => {
    setBusy(true);
    setError("");
    try {
      await client.admin.inventory.retireEngine(nodeId, "detach");
      setConfirm(false);
      await state.refresh();
      await onChange();
    } catch (failure) {
      setError(managementError(failure));
    } finally {
      setBusy(false);
    }
  };

  if (!retirement && (!verified || state.at === null)) return null;
  return (
    <section className="workbench-section" aria-label="引擎退役">
      <h3>托管管理</h3>
      {retirement?.phase === "draining" ? (
        <p role="status">
          已停止接单，等待 {retirement.pendingAllocations} 项环境归还。
        </p>
      ) : retirement?.phase === "waiting_for_device" ? (
        <p role="status">等待设备查实本机安装。</p>
      ) : retirement?.phase === "waiting_for_restart" ? (
        <p role="status">等待 Windows 重启后查实引擎已移除。</p>
      ) : retirement?.phase === "waiting_for_dependencies" ? (
        <p role="status">安装仍被其他实例或本机任务使用，已保留。</p>
      ) : retirement?.disposition ? (
        <p role="status">{resultLabels[retirement.disposition]}。</p>
      ) : confirm ? (
        <>
          <p>引擎将暂停接单，现有环境归还后解除托管。</p>
          <div className="workbench-toolbar">
            <button
              className="danger-button"
              type="button"
              disabled={busy || !connected}
              onClick={() => void retire()}
            >
              确认解除托管
            </button>
            <button
              className="secondary-button"
              type="button"
              disabled={busy}
              onClick={() => setConfirm(false)}
            >
              取消
            </button>
          </div>
        </>
      ) : (
        <button
          className="secondary-button"
          type="button"
          disabled={!connected || busy}
          onClick={() => setConfirm(true)}
        >
          解除托管
        </button>
      )}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
