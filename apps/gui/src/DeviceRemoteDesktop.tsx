import {
  useCallback,
  useContext,
  useEffect,
  useState,
  type FormEvent,
} from "react";
import type { RemoteClient, RemoteProtocol } from "@hitchlet/sdk";
import {
  RemoteSessionLabel,
  remoteProtocolLabels,
} from "./RemoteSessionLabel.js";
import { useManagementRead } from "./ManagementUI.js";
import { RemoteSessionTabsContext } from "./remote-session-tabs.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

const feedback = {
  unsupported: "此设备的系统、版本或现有配置不支持自动开通。",
  unavailable: "远程桌面未能开通。请检查设备是否在线及远程服务设置。",
};

type Result = Awaited<ReturnType<RemoteClient["enableDesktop"]>>;
type Reason = NonNullable<Result["reason"]>;

const setupReason: Record<Reason, string> = {
  offline: "设备离线",
  device_service_required: "需登记 Go 设备服务",
  device_service_update: "需更新 Go 设备服务",
  account_unavailable: "托管账户不可用",
  linux_system: "此 Linux 环境需要 apt 和 systemd",
  windows_edition: "此 Windows 版本不支持作为 RDP 主机",
  macos_screen_sharing: "需要在 Mac 上开启屏幕共享",
  macos_account_access: "需要在 Mac 上允许托管账户访问",
  desktop_port_busy: "VNC 会话或端口已被其他服务占用",
  desktop_unreachable: "远程桌面已启动，Controller 暂时无法连接",
};

const macInstructions = {
  macos_screen_sharing:
    "在 Mac 的「系统设置 → 通用 → 共享」开启「屏幕共享」，允许 Hitchlet 托管账户访问，再点开通。",
  macos_account_access:
    "在 Mac 的「系统设置 → 通用 → 共享 → 屏幕共享」中，将 Hitchlet 托管账户加入允许访问的用户，再点开通。",
};

export function DeviceRemoteDesktop({
  client,
  machineId,
  os,
  navigate,
  disabled,
}: {
  client: RemoteClient;
  machineId: string;
  os: "linux" | "windows" | "macos";
  navigate: Navigate;
  disabled: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>();
  const load = useCallback(
    () => client.desktopConfiguration(machineId),
    [client, machineId],
  );
  const configuration = useManagementRead(load);
  const active = configuration.data?.protocol;
  const setup = configuration.data?.setupProtocol;
  const desired = os === "windows" ? "rdp" : "vnc";
  const protocol = active ?? setup ?? desired;
  const reason = result?.reason ?? configuration.data?.reason;
  const cannotSubmit =
    reason === "offline" ||
    reason === "device_service_required" ||
    reason === "device_service_update" ||
    reason === "account_unavailable";
  const macHint =
    reason === "macos_screen_sharing" || reason === "macos_account_access"
      ? macInstructions[reason]
      : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      busy ||
      disabled ||
      cannotSubmit ||
      !setup ||
      active ||
      configuration.error
    )
      return;
    setBusy(true);
    setResult(undefined);
    try {
      const receipt = await client.enableDesktop(machineId);
      setResult(receipt);
      if (receipt.state === "ready") {
        configuration.acceptSnapshot({
          protocol: receipt.protocol,
          setupProtocol: receipt.protocol,
        });
      }
    } catch {
      setResult({ protocol: setup, state: "unavailable" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="workbench-section" aria-label="远程管理">
      <h3>远程管理</h3>
      <form
        className="hitchlet-remote-controls"
        onSubmit={(event) => void submit(event)}
      >
        <div className="hitchlet-remote-row">
          <strong>{remoteProtocolLabels[protocol]}</strong>
          <span className="muted">
            {disabled
              ? "Controller 连接中断"
              : configuration.error
                ? "无法读取远程桌面状态"
                : !configuration.data
                  ? "正在读取…"
                  : active
                    ? "已开通"
                    : reason
                      ? setupReason[reason]
                      : "未开通"}
          </span>
          {!configuration.error && setup && !active ? (
            <button
              className="secondary-button"
              type="submit"
              disabled={busy || disabled || cannotSubmit}
            >
              {busy ? "正在开通…" : "开通 " + remoteProtocolLabels[setup]}
            </button>
          ) : null}
          {!configuration.error && active && !disabled ? (
            <a
              className="workbench-link"
              href={workspaceHref("remote", null, {
                target: "device:" + machineId,
                protocol: active,
                connect: "new",
              })}
              onClick={(event) => followWorkspaceLink(event, navigate)}
            >
              打开 {remoteProtocolLabels[active]}
            </a>
          ) : null}
        </div>
        {!active && setup === "vnc" && os === "linux" ? (
          <p className="muted">
            使用 TigerVNC 为托管账户启动独立桌面，缺少组件时自动安装。
          </p>
        ) : null}
        {!active && macHint ? <p className="muted">{macHint}</p> : null}
        {result &&
        !result.reason &&
        (result.state === "unsupported" || result.state === "unavailable") ? (
          <p role="status">{feedback[result.state]}</p>
        ) : null}
      </form>
    </section>
  );
}

export function DeviceRemoteSessions({
  client,
  machineId,
  navigate,
  canOpen,
}: {
  client: RemoteClient;
  machineId: string;
  navigate: Navigate;
  canOpen: boolean;
}) {
  const [graphical, setGraphical] = useState<RemoteProtocol | null>(null);
  const { tabs, focus } = useContext(RemoteSessionTabsContext);
  const target = "device:" + machineId;
  const sessions = tabs.filter((tab) => tab.target === target);

  useEffect(() => {
    if (!canOpen) return;
    let current = true;
    setGraphical(null);
    void client.desktopProtocol(machineId).then(
      (protocol) => {
        if (current) setGraphical(protocol);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [client, machineId, canOpen]);

  const protocols: RemoteProtocol[] = graphical ? ["ssh", graphical] : ["ssh"];
  return (
    <section className="workbench-section" aria-label="远程控制">
      <div className="workbench-toolbar device-remote-heading">
        <h3>远程控制</h3>
        {canOpen ? (
          <div
            className="device-remote-protocols"
            role="group"
            aria-label="新建远程会话"
          >
            {protocols.map((protocol) => (
              <button
                key={protocol}
                type="button"
                className="secondary-button"
                aria-label={`新建 ${remoteProtocolLabels[protocol]} 会话`}
                onClick={() =>
                  navigate(
                    workspaceHref("remote", null, {
                      target,
                      protocol,
                      connect: "new",
                    }),
                  )
                }
              >
                {remoteProtocolLabels[protocol]}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <ul className="device-remote-session-list" aria-label="已打开的会话">
        {sessions.map((session) => (
          <li key={session.id}>
            <button
              type="button"
              className="workbench-record"
              onClick={() => {
                focus(session.id);
                navigate(workspaceHref("remote"));
              }}
            >
              <span>
                <RemoteSessionLabel
                  protocol={session.protocol}
                  startedAt={session.startedAt}
                />
              </span>
              <span className="muted">
                {session.status === "connected" ? "已连接" : "正在连接"}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {sessions.length === 0 ? (
        <p className="muted">暂无已打开的会话。</p>
      ) : null}
    </section>
  );
}
