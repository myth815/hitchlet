import React from "react";
import type {
  DeviceSshEnrollment,
  DeviceSshEnrollmentResult,
} from "@hitchlet/sdk";
import { DeviceConnectionSettings } from "./DeviceConnectionSettings.js";
import {
  managementError,
  useManagementRead,
  type ManagementUI,
} from "./ManagementUI.js";

const failures: Record<
  Extract<DeviceSshEnrollmentResult, { status: "failed" }>["stage"],
  string
> = {
  ssh: "SSH 连接失败，请检查节点地址、端口和登录凭据。",
  platform: "无法识别节点的系统或处理器架构。",
  upload: "安装包上传失败，请检查设备制品和节点的 SFTP 写入权限。",
  install: "服务安装失败，请检查管理员权限和节点现有的 Hitchlet 归属。",
  pair: "服务已安装，配对未完成。请检查节点证书和登记状态后重试。",
};

export function SshEnrollment({
  client,
  name,
  disabled,
}: {
  client: ManagementUI["client"];
  name: string;
  disabled: boolean;
}) {
  const inventory = client.admin.inventory;
  const [keyLogin, setKeyLogin] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [fingerprint, setFingerprint] = React.useState("");
  const [error, setError] = React.useState("");
  const [installed, setInstalled] =
    React.useState<
      Extract<DeviceSshEnrollmentResult, { status: "installed" }>
    >();
  const load = React.useCallback(
    () => inventory.deviceConnections(),
    [inventory],
  );
  const targets = useManagementRead(load);
  const online = targets.data?.some(
    (item) => item.identity === installed?.identity && item.status === "online",
  );

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const text = (field: string) => String(data.get(field) ?? "");
    const auth: DeviceSshEnrollment["auth"] = keyLogin
      ? {
          type: "key",
          privateKey: text("privateKey").trim(),
          ...(text("passphrase") ? { passphrase: text("passphrase") } : {}),
        }
      : { type: "password", password: text("password") };
    setBusy(true);
    setError("");
    setInstalled(undefined);
    try {
      const result = await inventory.enrollOverSsh({
        host: text("host").trim(),
        port: Number(text("port")),
        servicePort: Number(text("servicePort")),
        username: text("username").trim(),
        auth,
        ...(fingerprint ? { fingerprint } : {}),
        ...(name ? { name } : {}),
      });
      if (result.status === "verify") {
        setFingerprint(result.fingerprint);
        return;
      }
      setFingerprint("");
      if (result.status === "failed") {
        setError(failures[result.stage]);
        return;
      }
      for (const field of form.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement
      >('input[type="password"], textarea'))
        field.value = "";
      setInstalled(result);
      void targets.refresh();
    } catch (cause) {
      setError(managementError(cause));
    } finally {
      setBusy(false);
    }
  }

  const locked = disabled || busy;
  return (
    <>
      <form
        className="ssh-enrollment"
        autoComplete="off"
        onSubmit={(event) => void submit(event)}
        onChange={() => {
          setFingerprint("");
          setError("");
          setInstalled(undefined);
        }}
      >
        <label>
          节点地址
          <input
            required
            name="host"
            placeholder="固定 IP 或域名（支持 DDNS）"
            disabled={locked}
          />
        </label>
        <div className="ssh-ports">
          <label>
            SSH 端口
            <input
              required
              name="port"
              type="number"
              min={1}
              max={65535}
              defaultValue={22}
              disabled={locked}
            />
          </label>
          <label>
            WSS 端口
            <input
              required
              name="servicePort"
              type="number"
              min={1}
              max={65535}
              defaultValue={9443}
              disabled={locked}
            />
          </label>
        </div>
        <label>
          SSH 账号
          <input
            required
            name="username"
            placeholder="有安装服务权限的账号"
            disabled={locked}
          />
        </label>
        <label>
          登录方式
          <select
            disabled={locked}
            value={keyLogin ? "key" : "password"}
            onChange={(event) => setKeyLogin(event.target.value === "key")}
          >
            <option value="password">密码</option>
            <option value="key">SSH 私钥</option>
          </select>
        </label>
        {keyLogin ? (
          <>
            <label>
              SSH 私钥
              <textarea
                name="privateKey"
                required
                spellCheck={false}
                disabled={locked}
              />
            </label>
            <label>
              私钥口令
              <input
                name="passphrase"
                type="password"
                placeholder="可选"
                disabled={locked}
              />
            </label>
          </>
        ) : (
          <label>
            SSH 密码
            <input type="password" name="password" required disabled={locked} />
          </label>
        )}
        {fingerprint && (
          <p role="status">
            请核对节点的 SSH 主机指纹 <code>{fingerprint}</code>
          </p>
        )}
        <button type="submit" disabled={locked}>
          {busy
            ? "正在通过 SSH 登记…"
            : fingerprint
              ? "确认指纹并安装"
              : "通过 SSH 登记"}
        </button>
        {error && <p role="alert">{error}</p>}
        {installed && (
          <p role="status">
            {online ? "设备在线" : "服务已安装，等待 WSS 连接"} ·{" "}
            {installed.origin}
          </p>
        )}
        {installed && targets.error && <p role="alert">{targets.error}</p>}
      </form>
      <DeviceConnectionSettings client={client} disabled={locked} />
    </>
  );
}
