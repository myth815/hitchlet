import React from "react";
import { ComputeClientError, parseHostEnrollmentOrigin } from "@hitchlet/sdk";
import { managementError, type ManagementUI } from "./ManagementUI.js";
import { SshEnrollment } from "./SshEnrollment.js";
import { WorkbenchSections } from "./ResourceInspector.js";
import { ResourcePlatformIcon } from "./ResourcePlatformIcon.js";
import type { HostRetirement } from "./resource-topology-model.js";

type Client = ManagementUI["client"];
type EnrollmentSetup = Awaited<
  ReturnType<Client["admin"]["inventory"]["hostEnrollmentSetup"]>
>;

interface EnrollmentPanelProps {
  readonly client: Client;
  readonly disabled: boolean;
}

const platforms = [
  { id: "linux", label: "Linux", terminal: "终端" },
  { id: "macos", label: "macOS", terminal: "终端" },
  { id: "windows", label: "Windows", terminal: "管理员 PowerShell" },
] as const;
type Platform = (typeof platforms)[number];

function deviceInstallCommands(
  origin: string,
  name: string,
  insecureWs = false,
) {
  const shellLiteral = (value: string) =>
    "'" + value.replaceAll("'", "'\\''") + "'";
  const powershellLiteral = (value: string) =>
    "'" + value.replaceAll(/['‘’‚‛]/gu, (quote) => quote + quote) + "'";
  const temporary =
    "(u=" +
    shellLiteral(origin) +
    "; f=$(mktemp) && trap 'rm -f \"$f\"' EXIT && ";
  const install =
    ' && chmod +x "$f" && sudo "$f" install --controller "$u"' +
    (insecureWs ? " --insecure-ws" : "") +
    (name ? " --name " + shellLiteral(name) : "");
  return {
    linux:
      temporary +
      'wget -qO "$f" "$u/join/device/linux/$(uname -m)"' +
      install +
      ")",
    macos:
      temporary +
      '/usr/bin/curl -fsS "$u/join/device/macos/$(uname -m)" -o "$f"' +
      install +
      ")",
    windows:
      "& { $u=" +
      powershellLiteral(origin) +
      "; $a=$env:PROCESSOR_ARCHITEW6432; if (!$a) { $a=$env:PROCESSOR_ARCHITECTURE }; " +
      '$f="$env:TEMP\\$([guid]::NewGuid()).exe"; try { ' +
      'irm -UseBasicParsing "$u/join/device/windows/$a" -OutFile $f -ErrorAction Stop; & $f install --controller $u' +
      (insecureWs ? " --insecure-ws" : "") +
      (name ? " --name " + powershellLiteral(name) : "") +
      " } finally { Remove-Item -LiteralPath $f -ErrorAction SilentlyContinue } }",
  };
}

function enrollmentError(error: unknown): string {
  if (
    error instanceof ComputeClientError &&
    error.code === "host_enrollment_not_configured"
  )
    return "请检查 Controller 是否已提供设备安装包，并在「Hitchlet → 配置」中设置目标机可访问的地址。";
  return managementError(error);
}

/** Shows reusable commands to run on the target device. */
export function HostEnrollmentPanel({
  client,
  disabled,
}: EnrollmentPanelProps) {
  const [name, setName] = React.useState("");
  return (
    <section className="admin-card host-enrollment">
      <label className="host-enrollment-name">
        <span>机器名</span>
        <input
          maxLength={120}
          value={name}
          placeholder="默认使用目标机主机名"
          disabled={disabled}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <WorkbenchSections
        label="登记方式"
        sections={[
          {
            id: "passive",
            label: "被动登记",
            tip: "节点能访问 Hitchlet 时使用，尤其适合只有节点能看到 Hitchlet 的网络。节点 IP 可以变化，登记和后续连接都由节点发起。",
            content: (
              <PassiveEnrollment
                client={client}
                disabled={disabled}
                name={name.trim()}
              />
            ),
          },
          {
            id: "active",
            label: "主动登记",
            tip: "适合 Hitchlet 能访问节点的网络，节点无需访问 Hitchlet。节点须有可持续寻址的固定 IP 或域名，动态 IP 可用 DDNS。Hitchlet 先通过 SSH 登记，之后主动连接节点。",
            content: (
              <SshEnrollment
                client={client}
                disabled={disabled}
                name={name.trim()}
              />
            ),
          },
        ]}
      />
    </section>
  );
}

function PassiveEnrollment({
  client,
  disabled,
  name,
}: EnrollmentPanelProps & { name: string }) {
  const [address, setAddress] = React.useState<string>();
  const [setup, setSetup] = React.useState<EnrollmentSetup>();
  const [loadError, setLoadError] = React.useState("");
  const [attempt, setAttempt] = React.useState(0);
  const [notice, setNotice] = React.useState("");

  React.useEffect(() => {
    if (disabled) return;
    let active = true;
    void client.admin.inventory.hostEnrollmentSetup().then(
      (entry) => {
        if (!active) return;
        setSetup(entry);
        setLoadError("");
      },
      (error: unknown) => {
        if (active) setLoadError(enrollmentError(error));
      },
    );
    return () => {
      active = false;
    };
  }, [client, disabled, attempt]);

  function retrySetup(): void {
    setLoadError("");
    setNotice("");
    setAttempt((current) => current + 1);
  }

  const controllerAddress = address ?? setup?.deviceOrigin ?? "";
  const origin = parseHostEnrollmentOrigin(controllerAddress);
  const host = origin ? new URL(origin).hostname.toLowerCase() : "";
  const loopback =
    host === "localhost" ||
    host === "localhost." ||
    host === "[::1]" ||
    /^127(?:\.\d+){3}$/.test(host);
  const commands = origin
    ? deviceInstallCommands(origin, name.trim(), setup?.insecureWs)
    : undefined;
  const invalidAddress = Boolean(setup?.deviceOrigin && !origin);

  return (
    <div className="passive-enrollment">
      {setup?.deviceOrigin ? (
        <>
          <label className="host-enrollment-name">
            <span>Controller 地址</span>
            <input
              type="url"
              value={controllerAddress}
              placeholder="目标机可访问的 Controller 地址"
              aria-invalid={invalidAddress}
              disabled={disabled}
              onChange={(event) => {
                setAddress(event.currentTarget.value);
                setNotice("");
              }}
            />
          </label>
          {invalidAddress ? (
            <p role="status">请输入包含 HTTP 或 HTTPS 的 Controller 地址。</p>
          ) : null}
          {loopback ? (
            <p className="muted">
              当前地址仅适用于 Controller
              所在机器。登记其他设备时，填写目标机可访问的地址。
            </p>
          ) : null}
        </>
      ) : null}
      {commands ? (
        <div className="host-enrollment-commands">
          {platforms.map((platform) => (
            <EnrollmentCommand
              key={platform.id}
              platform={platform}
              value={commands[platform.id]}
              placeholder=""
              onCopy={setNotice}
            />
          ))}
        </div>
      ) : null}
      {!setup && !loadError && !disabled ? (
        <p role="status">正在载入加入命令…</p>
      ) : null}
      {loadError ? <p role="alert">{loadError}</p> : null}
      {loadError ? (
        <button type="button" disabled={disabled} onClick={retrySetup}>
          重试
        </button>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </div>
  );
}

/** Operates only on the registered device whose configuration is open. */
export function HostRetirementActions({
  client,
  host,
  disabled,
  onRetired,
}: {
  readonly client: Client;
  readonly host: HostRetirement;
  readonly disabled: boolean;
  readonly onRetired: () => Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<HostRetirement>();
  const [error, setError] = React.useState("");
  const draining = host.state === "draining" || result?.state === "draining";
  const retired = result?.state === "retired";

  async function retire(mode: "normal" | "force") {
    if (busy || disabled || retired) return;
    if (
      mode === "force" &&
      !window.confirm(
        "强制反注册 " +
          host.name +
          "？待回收分配 " +
          host.pendingAllocations +
          " 项。未查实回收的资源仍占用容量。",
      )
    )
      return;
    setBusy(true);
    setError("");
    try {
      setResult(await client.admin.inventory.retireHost(host.machineId, mode));
      await onRetired();
    } catch (failure) {
      setError(managementError(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="warning-button"
        disabled={disabled || busy || draining || retired}
        onClick={() => void retire("normal")}
      >
        反注册
      </button>
      <button
        type="button"
        className="danger-button"
        disabled={disabled || busy || retired}
        onClick={() => void retire("force")}
      >
        强制反注册
      </button>
      {retired ? (
        <p className="host-action-feedback" role="status">
          已反注册。
        </p>
      ) : draining ? (
        <p className="host-action-feedback" role="status">
          已停止接单，等待{" "}
          {host.state === "draining"
            ? host.pendingAllocations
            : result?.pendingAllocations}{" "}
          项分配归还或回收。
        </p>
      ) : null}
      {error ? (
        <p className="host-action-feedback" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/** Provides the device-specific fallback after the Controller retires the binding. */
export function ArchivedHostCleanup({
  host,
  disabled,
}: {
  readonly host: HostRetirement;
  readonly disabled: boolean;
}) {
  const [notice, setNotice] = React.useState("");
  const query = "?machineId=" + encodeURIComponent(host.machineId);
  return (
    <section className="admin-card">
      <h3>本机清理（兜底）</h3>
      <p>
        如果目标机仍有 Hitchlet 托管授权，在该设备上运行对应的离线清理脚本。
      </p>
      {host.pendingAllocations > 0 ? (
        <p>还有 {host.pendingAllocations} 项分配待查实回收。</p>
      ) : null}
      {!disabled ? (
        <div className="workbench-toolbar">
          <a download="CleanMachine.sh" href={"/join/CleanMachine.sh" + query}>
            下载 Linux / macOS 离线脚本
          </a>
          <a
            download="CleanMachine.cmd"
            href={"/join/CleanMachine.cmd" + query}
          >
            下载 Windows 离线脚本
          </a>
        </div>
      ) : null}
      <div className="host-enrollment-commands">
        {platforms.map((platform) => (
          <EnrollmentCommand
            key={platform.id}
            platform={platform}
            value={
              platform.id === "windows"
                ? ".\\CleanMachine.cmd"
                : "sudo sh ./CleanMachine.sh"
            }
            placeholder=""
            onCopy={setNotice}
            purpose="清理"
          />
        ))}
      </div>
      {notice ? <p role="status">{notice}</p> : null}
    </section>
  );
}

function EnrollmentCommand({
  platform,
  value,
  placeholder,
  onCopy,
  purpose = "加入",
}: {
  readonly platform: Platform;
  readonly value: string;
  readonly placeholder: string;
  readonly onCopy: (message: string) => void;
  readonly purpose?: "加入" | "清理";
}) {
  const field = React.useRef<HTMLTextAreaElement>(null);
  const id = React.useId();
  const copyLabel = "复制 " + platform.label + " " + purpose + "命令";

  async function copy() {
    const input = field.current;
    if (!input || !value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      input.focus();
      input.select();
      if (!document.execCommand?.("copy")) {
        onCopy("已选中命令，请手动复制");
        return;
      }
    }
    onCopy("已复制 " + platform.label + " 命令");
  }

  return (
    <div className="host-enrollment-command">
      <label htmlFor={id} title={platform.label + " · " + platform.terminal}>
        <ResourcePlatformIcon platform={platform.id} />
        {platform.id === "windows" ? <small>PowerShell</small> : null}
      </label>
      <div
        className="host-enrollment-command-field"
        data-command={value || placeholder}
      >
        <textarea
          id={id}
          ref={field}
          aria-label={platform.label + " " + purpose + "命令"}
          placeholder={placeholder}
          value={value}
          rows={1}
          readOnly
        />
      </div>
      <button
        type="button"
        className="quiet-button"
        aria-label={copyLabel}
        title={copyLabel}
        disabled={!value}
        onClick={() => void copy()}
      >
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="8" y="8" width="12" height="12" rx="2" />
          <path d="M16 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1" />
        </svg>
      </button>
    </div>
  );
}
