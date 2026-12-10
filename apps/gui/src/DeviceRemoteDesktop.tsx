import { useEffect, useState, type FormEvent } from "react";
import type { RemoteClient, RemoteProtocol } from "@hitchlet/sdk";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

const feedback = {
  ready: "远程桌面已可连接。",
  unsupported: "此设备的系统、版本或现有配置不支持自动开通。",
  unavailable: "远程桌面未能开通。请检查设备是否在线及远程服务设置。",
  manual:
    "请在 Mac 的「系统设置 → 通用 → 共享」打开「屏幕共享」，把 Hitchlet 托管账户加到允许访问的用户，然后点开通。",
};

type Result = Awaited<ReturnType<RemoteClient["enableDesktop"]>>;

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
  const protocol = os === "windows" ? "rdp" : "vnc";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await client.enableDesktop(machineId));
    } catch {
      setResult({ protocol, state: "unavailable" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="hitchlet-remote-controls"
      onSubmit={(event) => void submit(event)}
    >
      <h3>远程桌面</h3>
      {os === "linux" ? (
        <p>为托管账户安装 TigerVNC 并启动独立桌面。</p>
      ) : os === "macos" ? (
        <p>在 Mac 上启用屏幕共享后，Hitchlet 会配置托管账户的登录凭据。</p>
      ) : null}
      <div className="hitchlet-remote-row">
        <button type="submit" disabled={busy || disabled}>
          {busy ? "正在开通…" : "开通远程桌面"}
        </button>
        {result?.state === "ready" ? (
          <a
            className="workbench-link"
            href={workspaceHref("remote", null, {
              target: "device:" + machineId,
              protocol,
              connect: "1",
            })}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            打开 {protocol.toUpperCase()}
          </a>
        ) : null}
      </div>
      {result ? <p role="status">{feedback[result.state]}</p> : null}
    </form>
  );
}

export function DeviceRemoteLinks({
  client,
  machineId,
  navigate,
}: {
  client: RemoteClient;
  machineId: string;
  navigate: Navigate;
}) {
  const [graphical, setGraphical] = useState<RemoteProtocol | null>(null);
  useEffect(() => {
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
  }, [client, machineId]);

  const protocols: RemoteProtocol[] = graphical ? ["ssh", graphical] : ["ssh"];
  return (
    <section aria-label="远程控制">
      <h3>远程控制</h3>
      <div className="hitchlet-remote-row">
        {protocols.map((protocol) => (
          <a
            key={protocol}
            className="workbench-link"
            href={workspaceHref("remote", null, {
              target: "device:" + machineId,
              protocol,
              connect: "1",
            })}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            {protocol === "ssh"
              ? "SSH"
              : "远程桌面 · " + protocol.toUpperCase()}
          </a>
        ))}
      </div>
    </section>
  );
}
