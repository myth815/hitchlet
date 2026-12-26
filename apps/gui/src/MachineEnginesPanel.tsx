import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import type {
  EngineRetirement,
  EngineRetirementAction,
  HitchletClient,
  MachineEngineInstance,
} from "@hitchlet/sdk";
import { EngineStorageSettings } from "./EngineStorageSettings.js";
import { HostSettingTabs } from "./HostSettingTabs.js";
import { engineDeploymentIssues } from "./engine-deployment-issues.js";
import { managementError, useManagementRead } from "./ManagementUI.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

const states = {
  discovered: "未接管",
  attached: "已接管",
  managed: "Hitchlet 安装",
  detached: "已解除托管",
};
const tabs = [
  ["docker", "Docker Engine"],
  ["vm", "VM Engine"],
] as const;
type Family = (typeof tabs)[number][0];
const installStatus = {
  installed: "已安装",
  installing: "正在准备",
};

export function engineRetirementLabel(receipt: EngineRetirement): string {
  switch (receipt.phase) {
    case "draining":
      return receipt.pendingAllocations > 0
        ? `已停止接单，等待 ${receipt.pendingAllocations} 项环境归还`
        : "已停止接单，正在处理";
    case "waiting_for_device":
      return "等待设备确认";
    case "waiting_for_restart":
      return "等待主机重启后确认";
    case "waiting_for_dependencies":
      return "安装仍被其他实例或本机任务使用，已保留";
    case "retired":
      return receipt.disposition === "removed"
        ? "已卸载"
        : receipt.disposition === "host_retired"
          ? "已交由设备反注册处理"
          : "已解除托管";
  }
}

export function MachineEnginesPanel({
  client,
  machineId,
  usageMode,
  connected,
  navigate,
  onChanged,
  allowVmSetup,
  vmTransport,
}: {
  client: HitchletClient;
  machineId: string;
  usageMode: "dedicated" | "shared";
  connected: boolean;
  navigate: Navigate;
  onChanged: () => void;
  allowVmSetup: boolean;
  vmTransport: ReactNode;
}) {
  const inventory = client.admin.inventory;
  const load = useCallback(
    () => inventory.machineEngines(machineId),
    [inventory, machineId],
  );
  const state = useManagementRead(load);
  const [selectedFamily, setFamily] = useState<Family | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const installListId = useId();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const refresh = state.refresh;
  const view = state.data;
  const family =
    selectedFamily ??
    (view?.vm.operation?.phase === "restart_required" ? "vm" : "docker");

  useEffect(() => {
    if (!connected) return;
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => window.clearInterval(timer);
  }, [connected, refresh]);

  const rows =
    view?.instances.filter(
      (row) => (row.provider === "docker") === (family === "docker"),
    ) ?? [];
  const installOptions =
    view?.installOptions.filter(
      (option) =>
        option.family === family && (family === "docker" || allowVmSetup),
    ) ?? [];
  const dockerOperation = family === "docker" ? view?.docker.operation : null;
  const vmOperation = family === "vm" ? view?.vm.operation : null;
  const installing =
    (dockerOperation?.phase === "running" &&
      dockerOperation.issue !== "docker_desktop_needs_start") ||
    vmOperation?.phase === "waiting_for_device" ||
    vmOperation?.phase === "waiting_for_runtime";

  async function run(key: string, task: () => Promise<unknown>) {
    setBusy(key);
    setError("");
    try {
      await task();
      onChanged();
      return true;
    } catch (cause) {
      setError(managementError(cause));
      return false;
    } finally {
      await refresh();
      setBusy("");
    }
  }

  function adopt(row: MachineEngineInstance) {
    if (row.provider === "docker") {
      const nativeId = row.nativeId;
      if (!nativeId) return;
      return run(row.id, () =>
        inventory.attachDeviceDocker(machineId, nativeId),
      );
    }
    return run(row.id, () => inventory.prepareVmEngine(machineId));
  }

  function restartForEngine(id: string) {
    const shared = usageMode === "shared";
    if (
      shared &&
      !window.confirm(
        "确认现在重启这台共享设备？已登录用户的会话会中断，请先保存工作。",
      )
    )
      return;
    return run(id, async () => {
      const result = await inventory.requestDevicePower(
        machineId,
        "restart",
        "machines",
        undefined,
        shared ? id : undefined,
      );
      if (result.state !== "accepted") setError("Windows 未接受重启请求。");
    });
  }

  function retire(
    row: MachineEngineInstance,
    nodeId: string,
    action: EngineRetirementAction,
  ) {
    const outcome =
      action === "uninstall"
        ? "回收完成后解除托管并卸载引擎。本机自建的环境或数据仍占用引擎时，会保留引擎。"
        : "回收完成后解除托管，保留引擎和本机自建的环境。";
    const title = action === "uninstall" ? "卸载" : "解除托管";
    if (
      !window.confirm(
        `${title} ${row.name}？将停止接单并等待现有环境归还。${outcome}`,
      )
    )
      return;
    return run(row.id, () => inventory.retireEngine(nodeId, action));
  }

  return (
    <section className="workbench-section" aria-label="引擎">
      <div className="workbench-toolbar">
        <HostSettingTabs
          label="引擎"
          options={tabs}
          value={family}
          disabled={false}
          onChange={setFamily}
        />
        {installOptions.length > 0 ? (
          <button
            type="button"
            className="secondary-button"
            aria-expanded={installOpen}
            aria-controls={installOpen ? installListId : undefined}
            onClick={() => setInstallOpen(!installOpen)}
          >
            安装引擎
          </button>
        ) : null}
      </div>
      {installOpen && installOptions.length > 0 ? (
        <ul
          id={installListId}
          className="workbench-list"
          aria-label="支持的引擎安装方案"
        >
          {installOptions.map((option) => (
            <li key={option.id} className="workbench-toolbar">
              <strong>{option.name}</strong>
              {option.provider === "hyperv" && option.status === "available" ? (
                <span className="muted">
                  {usageMode === "dedicated"
                    ? "如需重启，Windows 将自动重启"
                    : "如需重启，由管理员确认重启时间"}
                </span>
              ) : null}
              {option.status === "available" ? (
                <button
                  type="button"
                  className="secondary-button"
                  aria-label={`安装 ${option.name}`}
                  disabled={!connected || !!busy}
                  onClick={() =>
                    void run(option.id, () =>
                      inventory.installMachineEngine(machineId, option.id),
                    )
                  }
                >
                  安装
                </button>
              ) : (
                <span className="muted">{installStatus[option.status]}</span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {installing ? <p role="status">正在准备引擎…</p> : null}
      {vmOperation?.issue === "artifact_unavailable" ? (
        <p role="status">等待运行时制品可用。</p>
      ) : null}
      {dockerOperation?.issue === "docker_desktop_needs_start" ? (
        <p role="status">{engineDeploymentIssues.docker_desktop_needs_start}</p>
      ) : null}
      {vmOperation?.issue === "installer_unavailable" ? (
        <p role="alert">这台设备没有可用的 Tart 安装制品。</p>
      ) : null}
      {dockerOperation?.phase === "awaiting_connection" ? (
        <p role="status">正在等待引擎通过连接核验。</p>
      ) : null}
      {dockerOperation?.phase === "failed" && dockerOperation.issue ? (
        <p role="alert">{engineDeploymentIssues[dockerOperation.issue]}</p>
      ) : dockerOperation?.phase === "failed" ||
        (vmOperation?.phase === "failed" &&
          vmOperation.issue !== "installer_unavailable") ? (
        <p role="alert">引擎准备失败，可以重试。</p>
      ) : null}
      {error || state.error ? (
        <p role="alert">{error || "无法读取引擎清单。"}</p>
      ) : null}
      {vmOperation?.phase === "restart_required" ? (
        <div className="workbench-toolbar">
          <strong>Hyper-V</strong>
          <span role="status">等待重启可用</span>
          <button
            type="button"
            className="secondary-button"
            disabled={!connected || !!busy}
            onClick={() => void restartForEngine(vmOperation.id)}
          >
            重启
          </button>
        </div>
      ) : null}
      <div aria-label={family === "docker" ? "Docker Engine" : "VM Engine"}>
        {rows.length ? (
          <ul className="workbench-list">
            {rows.map((row) => {
              const active = row.nodes.filter((node) => node.active);
              const storageScopes = [
                ...new Map(
                  active
                    .filter((node) => node.runtimeId)
                    .map((node) => [node.runtimeId, node]),
                ).values(),
              ];
              const retiring =
                row.retirement && row.retirement.phase !== "retired";
              return (
                <li key={row.id} className="admin-card">
                  <div className="workbench-toolbar">
                    <strong>{row.name}</strong>
                    {row.version ? <span>{row.version}</span> : null}
                    <span className="muted">
                      {row.retirement && (retiring || row.state === "detached")
                        ? engineRetirementLabel(row.retirement)
                        : states[row.state]}
                    </span>
                    {row.scope === "runtime" ? (
                      <span className="muted">运行作用域</span>
                    ) : null}
                    {row.provider === "hyperv" &&
                    row.retirement?.phase === "waiting_for_restart" ? (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={!connected || !!busy}
                        onClick={() =>
                          void restartForEngine(row.retirement!.id)
                        }
                      >
                        重启
                      </button>
                    ) : null}
                    {row.canAdopt &&
                    (row.provider !== "docker" || row.nativeId) &&
                    (family === "docker" || allowVmSetup) ? (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={!connected || !!busy || installing}
                        onClick={() => void adopt(row)}
                      >
                        接管
                      </button>
                    ) : null}
                    {!retiring && active.length === 1 ? (
                      <>
                        <button
                          type="button"
                          className="warning-button"
                          disabled={!connected || !!busy}
                          onClick={() =>
                            void retire(row, active[0]!.id, "detach")
                          }
                        >
                          解除托管
                        </button>
                        {row.canUninstall ? (
                          <button
                            type="button"
                            className="danger-button"
                            disabled={!connected || !!busy}
                            onClick={() =>
                              void retire(row, active[0]!.id, "uninstall")
                            }
                          >
                            卸载
                          </button>
                        ) : null}
                      </>
                    ) : null}
                    {active.map((node) => {
                      const label =
                        active.length === 1
                          ? "定位节点"
                          : `定位节点 · ${node.name}`;
                      return (
                        <a
                          key={node.id}
                          className="workbench-link engine-node-jump"
                          aria-label={label}
                          title={label}
                          href={workspaceHref("environments", null, {
                            view: "topology",
                            resource: "node:" + node.id,
                          })}
                          onClick={(event) =>
                            followWorkspaceLink(event, navigate)
                          }
                        >
                          <svg
                            viewBox="0 0 24 24"
                            width="18"
                            height="18"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            aria-hidden="true"
                          >
                            <circle cx="12" cy="12" r="7" />
                            <circle cx="12" cy="12" r="2" />
                            <path d="M12 2v5m0 10v5M2 12h5m10 0h5" />
                          </svg>
                        </a>
                      );
                    })}
                  </div>
                  {!retiring &&
                    storageScopes.map((node) => (
                      <EngineStorageSettings
                        key={node.runtimeId}
                        storage={node.storage ?? null}
                        provider={row.provider}
                        disabled={!connected || !!busy}
                        onSave={(change) =>
                          run(node.id, () =>
                            inventory.configureEngineStorage(
                              node.id,
                              change,
                              crypto.randomUUID(),
                            ),
                          )
                        }
                      />
                    ))}
                </li>
              );
            })}
          </ul>
        ) : view && vmOperation?.phase !== "restart_required" ? (
          <p className="muted">
            {family === "docker" && !installOptions.length
              ? "未发现 Docker Engine，当前设备暂无可用的 Docker 安装方案。"
              : "暂无发现或已接管的引擎。"}
          </p>
        ) : null}
      </div>
      {family === "vm" && vmTransport ? (
        <details>
          <summary>运行时连接</summary>
          {vmTransport}
        </details>
      ) : null}
    </section>
  );
}
