import React from "react";
import type { HitchletClient } from "@hitchlet/sdk";
import { managementError, useManagementRead } from "./ManagementUI.js";

const providers = { hyperv: "Hyper-V", tart: "Tart" };
const issues = {
  unsupported_platform: "当前设备不支持这个虚拟化引擎。",
  installer_unavailable: "设备尚未准备 Tart 安装文件。",
  artifact_unavailable: "设备未能下载或校验 Controller 发布的制品。",
  runtime_setup_failed: "运行时归属或设备配置未通过核验。",
  native_setup_failed: "设备未能查实引擎已就绪，可重试原操作。",
};

export function VmEngineSetupPanel({
  client,
  machineId,
  connected,
}: {
  readonly client: HitchletClient;
  readonly machineId: string;
  readonly connected: boolean;
}) {
  const load = React.useCallback(
    () => client.admin.inventory.vmEngineSetup(machineId),
    [client, machineId],
  );
  const state = useManagementRead(load);
  const provider = state.data?.provider;
  const operation = state.data?.operation;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");

  if (!provider) return null;
  const name = providers[provider];
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      await client.admin.inventory.prepareVmEngine(machineId);
    } catch (failure) {
      setError(managementError(failure));
    } finally {
      await state.refresh();
      setBusy(false);
    }
  };
  return (
    <section className="workbench-section" aria-label={name + " 安装"}>
      <h3>{name}</h3>
      {operation?.phase === "waiting_for_device" ? (
        <p role="status">等待设备执行安装或核验现有引擎。</p>
      ) : null}
      {operation?.phase === "restart_required" ? (
        <p role="status">等待 Windows 重启，设备回连后会继续核验。</p>
      ) : null}
      {operation?.phase === "waiting_for_runtime" ? (
        <p role="status">设备会在运行时可用后继续登记运行节点。</p>
      ) : null}
      {operation?.phase === "ready" ? (
        <p role="status">
          {operation.ownership === "managed"
            ? "本机托管引擎已就绪。"
            : "现有本机引擎已验真。"}
          {operation.nodeId
            ? "运行节点已登记。"
            : "可以继续接入已准备的运行时。"}
        </p>
      ) : null}
      {operation?.issue ? <p role="alert">{issues[operation.issue]}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {!operation ||
      operation.phase === "failed" ||
      operation.phase === "retired" ||
      (operation.phase === "ready" && !operation.nodeId) ? (
        <button
          type="button"
          disabled={!connected || busy}
          onClick={() => void start()}
        >
          {operation?.phase === "ready"
            ? "继续接入运行时"
            : operation?.phase === "failed"
              ? "重试原安装操作"
              : "安装或核验 " + name}
        </button>
      ) : null}
    </section>
  );
}
