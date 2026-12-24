import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  DesktopPack,
  LeaseDesktopProtocol,
  RemoteClient,
  RemoteProtocol,
} from "@hitchlet/sdk";
import {
  desktopPackLabels,
  RemoteSessionLabel,
  remoteProtocolLabels,
} from "./RemoteSessionLabel.js";
import { useManagementRead } from "./ManagementUI.js";
import { OsFact, OsInformationSection } from "./OsInformationSection.js";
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
const desktopGroups: ReadonlyArray<{
  label: string;
  packs: readonly DesktopPack[];
}> = [
  { label: "基础版", packs: ["basic"] },
  { label: "进阶版", packs: ["lxqt", "xfce", "mate"] },
  { label: "高级版", packs: ["cinnamon", "gnome"] },
  { label: "豪华版", packs: ["plasma"] },
];

type Result = Awaited<ReturnType<RemoteClient["enableDesktop"]>>;
type Reason = NonNullable<Result["reason"]>;

interface DesktopAttempt {
  readonly client: RemoteClient;
  readonly machineId: string;
  readonly observedAt: number;
  readonly result: Result;
}

const setupReason: Record<Reason, string> = {
  offline: "设备离线",
  device_service_required: "需登记 Go 设备服务",
  device_service_update: "需更新 Go 设备服务",
  account_unavailable: "托管账户不可用",
  linux_system: "此 Linux 环境需要 systemd",
  windows_edition: "此 Windows 版本不支持作为 RDP 主机",
  macos_screen_sharing: "需要在 Mac 上开启屏幕共享",
  macos_account_access: "需要在 Mac 上允许托管账户访问",
  desktop_port_busy: "VNC 会话或端口已被其他服务占用",
  desktop_tool_unavailable: "设备上没有可用的 VNC 工具包",
  desktop_unreachable: "远程桌面已启动，Controller 暂时无法连接",
};

const macInstructions = {
  macos_screen_sharing:
    "在 Mac 的「系统设置 → 通用 → 共享」开启「屏幕共享」或「远程管理」，再点开通。",
  macos_account_access:
    "在 Mac 的「系统设置 → 通用 → 共享」中，将 Hitchlet 托管账户加入当前服务的允许访问列表。使用「远程管理」时为该账户勾选观察和控制，再点开通。",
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
  const [result, setResult] = useState<DesktopAttempt>();
  const submitSequence = useRef(0);
  const owner = useRef({ client, machineId });
  owner.current = { client, machineId };
  const load = useCallback(
    () => client.desktopConfiguration(machineId),
    [client, machineId],
  );
  const configuration = useManagementRead(load);
  useEffect(() => {
    submitSequence.current += 1;
    setBusy(false);
    setResult(undefined);
  }, [client, machineId]);
  const fresh =
    result &&
    result.client === client &&
    result.machineId === machineId &&
    configuration.at !== null &&
    result.observedAt >= configuration.at
      ? result.result
      : undefined;
  const active = configuration.data?.protocol;
  const desktops = configuration.data?.desktops ?? [];
  const current = configuration.data?.desktop;
  const setup = configuration.data?.setupProtocol;
  const desired = os === "windows" ? "rdp" : "vnc";
  const protocol = active ?? setup ?? desired;
  const reason = fresh?.reason ?? configuration.data?.reason;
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
    const requestClient = client;
    const requestMachineId = machineId;
    const request = ++submitSequence.current;
    const currentRequest = () =>
      request === submitSequence.current &&
      owner.current.client === requestClient &&
      owner.current.machineId === requestMachineId;
    setBusy(true);
    setResult(undefined);
    try {
      const receipt = await client.enableDesktop(machineId);
      if (!currentRequest()) return;
      setResult({
        client: requestClient,
        machineId: requestMachineId,
        observedAt: Date.now(),
        result: receipt,
      });
      if (receipt.state === "ready") {
        configuration.acceptSnapshot({
          protocol: receipt.protocol,
          setupProtocol: receipt.protocol,
          ...(desktops.length ? { desktops } : {}),
          ...(receipt.desktop ? { desktop: receipt.desktop } : {}),
        });
      }
    } catch {
      if (!currentRequest()) return;
      setResult({
        client: requestClient,
        machineId: requestMachineId,
        observedAt: Date.now(),
        result: { protocol: setup, state: "unavailable" },
      });
    } finally {
      if (currentRequest()) setBusy(false);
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
          {current ? (
            <span className="muted">{desktopPackLabels[current]}</span>
          ) : null}
          {!configuration.error && setup && !active && !desktops.length ? (
            <button
              className="secondary-button"
              type="submit"
              disabled={busy || disabled || cannotSubmit}
            >
              {busy ? "正在配置…" : "开通 " + remoteProtocolLabels[setup]}
            </button>
          ) : null}
          {!configuration.error && active && !disabled && !desktops.length ? (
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
        {!active && macHint ? <p className="muted">{macHint}</p> : null}
        {fresh &&
        !fresh.reason &&
        (fresh.state === "unsupported" || fresh.state === "unavailable") ? (
          <p role="status">{feedback[fresh.state]}</p>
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
  sshAvailable = true,
}: {
  client: RemoteClient;
  machineId: string;
  navigate: Navigate;
  canOpen: boolean;
  sshAvailable?: boolean;
}) {
  const target = "device:" + machineId;
  const load = useCallback(
    () =>
      canOpen ? client.desktopConfiguration(machineId) : Promise.resolve(null),
    [client, machineId, canOpen],
  );
  const state = useManagementRead(load);
  const data = state.data;
  return (
    <RemoteSessions
      key={target + (canOpen ? "" : ":closed")}
      target={target}
      navigate={navigate}
      protocols={
        canOpen
          ? [
              ...(sshAvailable ? (["ssh"] as const) : []),
              ...(data?.protocol ? [data.protocol] : []),
            ]
          : []
      }
      desktops={canOpen ? data?.desktops : undefined}
      activeDesktop={canOpen ? data?.desktop : undefined}
      onUnload={async (_protocol, desktop) => {
        if (!desktop) return;
        state.acceptSnapshot(await client.disableDesktop(machineId, desktop));
      }}
    />
  );
}

export function LeaseRemoteSessions({
  client,
  ticketId,
  navigate,
  connected,
}: {
  client: RemoteClient;
  ticketId: string | null;
  navigate: Navigate;
  connected: boolean;
}) {
  const target = "lease:" + ticketId;
  const load = useCallback(async () => {
    if (!ticketId || !connected) return;
    const [targets, services] = await Promise.all([
      client.targets().catch(() => []),
      client.leaseServices(ticketId).catch(() => []),
    ]);
    return {
      protocols:
        targets.find((entry) => entry.kind === "lease" && entry.id === ticketId)
          ?.protocols ?? [],
      services,
    };
  }, [client, ticketId, connected]);
  const state = useManagementRead(load);
  const data = state.data;
  const ssh = data?.services.find((entry) => entry.protocol === "ssh");
  const vnc = data?.services.find((entry) => entry.protocol === "vnc");
  const protocols = data?.protocols ?? [];
  return (
    <RemoteSessions
      key={target + (connected ? "" : ":disconnected")}
      target={target}
      navigate={navigate}
      protocols={
        ssh && !protocols.includes("ssh") ? ["ssh", ...protocols] : protocols
      }
      desktops={vnc?.desktops}
      activeDesktop={vnc?.state === "ready" ? vnc.desktop : undefined}
      activeSsh={ssh?.state === "ready"}
      onUnload={async (protocol, desktop) => {
        if (!ticketId || !data) return;
        const services = await client.changeLeaseService(
          ticketId,
          protocol,
          false,
          desktop,
        );
        if (
          services.some(
            (entry) => entry.protocol === protocol && entry.state === "closing",
          )
        )
          throw new Error("远程服务仍在关闭");
        state.acceptSnapshot({
          protocols:
            protocol === "vnc"
              ? protocols.filter((item) => item !== "vnc")
              : protocols,
          services,
        });
      }}
    />
  );
}

type RemoteEntry = {
  protocol: RemoteProtocol;
  desktop?: DesktopPack;
  active?: boolean;
};

function RemoteSessions({
  target,
  navigate,
  protocols,
  desktops,
  activeDesktop,
  activeSsh,
  onUnload,
}: {
  target: string;
  navigate: Navigate;
  protocols: readonly RemoteProtocol[];
  desktops: readonly DesktopPack[] | undefined;
  activeDesktop: DesktopPack | undefined;
  activeSsh?: boolean;
  onUnload: (
    protocol: LeaseDesktopProtocol,
    desktop?: DesktopPack,
  ) => Promise<void>;
}) {
  const { tabs, focus } = useContext(RemoteSessionTabsContext);
  const [unloading, setUnloading] = useState(false);
  const [unloadError, setUnloadError] = useState("");
  const sessions = tabs.filter((tab) => tab.target === target);
  const groups = desktopGroups
    .map(({ label, packs }) => ({
      label,
      entries: packs
        .filter((pack) => desktops?.includes(pack))
        .map(
          (desktop): RemoteEntry => ({
            protocol: "vnc",
            desktop,
            active: desktop === activeDesktop,
          }),
        ),
    }))
    .filter(({ entries }) => entries.length);
  const protocolGroups = protocols
    .filter((protocol) => !groups.length || protocol !== "vnc")
    .map((protocol) => ({
      label: protocol === "ssh" ? "命令行" : remoteProtocolLabels[protocol],
      entries: [{ protocol, active: protocol === "ssh" && activeSsh === true }],
    }));
  const rows: { label: string; entries: RemoteEntry[] }[] = [
    ...protocolGroups,
    ...groups,
  ];
  const open = (protocol: RemoteProtocol, desktop?: DesktopPack) =>
    navigate(
      workspaceHref("remote", null, {
        target,
        protocol,
        desktop: desktop ?? null,
        connect: "new",
      }),
    );

  async function unload(protocol: LeaseDesktopProtocol, desktop?: DesktopPack) {
    if (unloading) return;
    setUnloading(true);
    setUnloadError("");
    try {
      await onUnload(protocol, desktop);
    } catch {
      setUnloadError(
        desktop ? "桌面卸载未完成，请重试。" : "SSH 关闭未完成，请重试。",
      );
    } finally {
      setUnloading(false);
    }
  }

  return (
    <OsInformationSection title="远程控制">
      {unloadError ? <p role="alert">{unloadError}</p> : null}
      <dl
        className="workbench-facts device-remote-entry-list"
        aria-label="远程入口"
      >
        {rows.map(({ label, entries }) => {
          const opened = sessions.filter((session) =>
            entries.some(
              ({ protocol, desktop }) =>
                session.protocol === protocol &&
                (!desktop || desktop === (session.desktop ?? activeDesktop)),
            ),
          );
          return (
            <OsFact key={label} label={label}>
              <div className="device-remote-entries">
                {entries.map(({ protocol, desktop, active }: RemoteEntry) => {
                  const name = desktop
                    ? desktopPackLabels[desktop]
                    : remoteProtocolLabels[protocol];
                  const action = desktop ? "卸载 " + name : "关闭 SSH";
                  return (
                    <div
                      className="device-remote-entry"
                      key={desktop ?? protocol}
                      data-active={active || undefined}
                    >
                      <button
                        type="button"
                        className="device-remote-entry-name"
                        aria-label={desktop ? undefined : `新建 ${name} 会话`}
                        disabled={unloading}
                        onClick={() => open(protocol, desktop)}
                      >
                        {name}
                      </button>
                      {active && protocol !== "rdp" ? (
                        <button
                          type="button"
                          className="device-remote-active"
                          aria-label={action}
                          title={"已激活，点击" + action}
                          disabled={unloading}
                          onClick={() => void unload(protocol, desktop)}
                        >
                          <span aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {opened.length ? (
                <ul
                  className="device-remote-session-list"
                  aria-label="已打开的会话"
                >
                  {opened.map((session) => (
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
                            {...(session.desktop
                              ? { desktop: session.desktop }
                              : {})}
                            startedAt={session.startedAt}
                          />
                        </span>
                        <span className="muted">
                          {session.status === "connected"
                            ? "已连接"
                            : "正在连接"}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </OsFact>
          );
        })}
      </dl>
    </OsInformationSection>
  );
}
