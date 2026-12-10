import React from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";

const issues = {
  unsupported_platform: "当前自动安装支持 Ubuntu。",
  deployment_failed:
    "未能确认 Docker Engine 已启动。检查主机管理连接后可继续同一操作。",
  engine_owned_elsewhere: "该 Engine 已经关联到其他主机。",
  registration_failed:
    "Engine 已启动，登记未完成。检查主机容量与连接后可继续。",
};

/** Deploys the Engine on this OS and reads the same operation after refresh. */
export function EngineDeploymentPanel({
  client,
  machineId,
  connected,
  onRegistered,
  deviceService = false,
}: {
  readonly client: HitchletClient;
  readonly machineId: string;
  readonly connected: boolean;
  readonly onRegistered: () => void;
  readonly deviceService?: boolean;
}): React.JSX.Element | null {
  const load = React.useCallback(
    () => client.admin.inventory.engineDeployment(machineId),
    [client, machineId],
  );
  const state = useManagementRead(load);
  const operation = state.data?.operation;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const reported = React.useRef<string | null>(null);

  React.useEffect(() => {
    if (operation?.phase !== "running") return;
    const timer = window.setInterval(() => void state.refresh(), 1_500);
    return () => window.clearInterval(timer);
  }, [operation?.phase, state.refresh]);

  React.useEffect(() => {
    if (!operation?.nodeId || reported.current === operation.nodeId) return;
    reported.current = operation.nodeId;
    onRegistered();
  }, [onRegistered, operation?.nodeId]);

  if (!state.data?.available && !operation) return null;
  return (
    <section className="workbench-section" aria-label="Docker Engine 部署">
      <h3>Docker Engine</h3>
      {operation?.phase === "running" ? (
        <p role="status">正在部署或核验已有引擎…</p>
      ) : null}
      {operation?.phase === "awaiting_connection" ? (
        <p role="status">
          Docker Engine {operation.engineVersion} 已启动，正在等待管理连接核验。
        </p>
      ) : null}
      {operation?.phase === "registered" ? (
        <p role="status">
          Docker Engine {operation.engineVersion} 已登记
          {operation.ownership === "managed"
            ? " · Hitchlet 托管"
            : operation.ownership === "attached"
              ? " · 接入已有引擎"
              : ""}
        </p>
      ) : null}
      {operation?.issue ? <p role="alert">{issues[operation.issue]}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {operation?.phase !== "registered" && state.data?.available ? (
        <button
          type="button"
          disabled={!connected || busy}
          onClick={() => {
            setBusy(true);
            setError("");
            void client.admin.inventory
              .deployEngine(machineId)
              .catch((failure: unknown) => setError(managementError(failure)))
              .finally(async () => {
                await state.refresh();
                setBusy(false);
              });
          }}
        >
          {operation
            ? "检查并继续部署"
            : deviceService
              ? "安装 Docker Engine"
              : "部署或接管 Docker Engine"}
        </button>
      ) : null}
    </section>
  );
}
