import React from "react";
import { ComputeClientError, parseHostEnrollmentOrigin } from "@hitchlet/sdk";
import {
  managementError,
  useManagementRead,
  type ManagementUI,
} from "./ManagementUI.js";
import { ResourcePlatformIcon } from "./ResourcePlatformIcon.js";
import type { HostRetirement } from "./resource-topology-model.js";

type Client = ManagementUI["client"];
type Snapshot = Awaited<
  ReturnType<Client["admin"]["inventory"]["machineSshInventory"]>
>;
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

function joinCommands(
  scripts: NonNullable<EnrollmentSetup["scripts"]>,
  name: string,
) {
  const shellLiteral = (value: string) =>
    "'" + value.replaceAll("'", "'\\''") + "'";
  const powershellLiteral = (value: string) =>
    "'" + value.replaceAll(/['‘’‚‛]/gu, (quote) => quote + quote) + "'";
  const file = "RegisterMachine";
  const shellRun =
    " && sudo sh ./" +
    file +
    ".sh" +
    (name ? " --name " + shellLiteral(name) : "");
  const windowsDownload =
    "& { irm -UseBasicParsing " +
    powershellLiteral(scripts.cmd) +
    " -OutFile " +
    file +
    ".cmd -ErrorAction Stop; ";
  return {
    linux: "wget -qO " + file + ".sh " + shellLiteral(scripts.sh) + shellRun,
    macos:
      "/usr/bin/curl -fsS " +
      shellLiteral(scripts.sh) +
      " -o " +
      file +
      ".sh" +
      shellRun,
    windows: name
      ? windowsDownload +
        "$previous = $env:HITCHLET_BOOTSTRAP_NAME; try { " +
        "$env:HITCHLET_BOOTSTRAP_NAME = " +
        powershellLiteral(name) +
        "; .\\RegisterMachine.cmd } finally { $env:HITCHLET_BOOTSTRAP_NAME = $previous } }"
      : windowsDownload + ".\\" + file + ".cmd }",
  };
}

function deviceInstallCommands(origin: string, name: string) {
  const shellLiteral = (value: string) =>
    "'" + value.replaceAll("'", "'\\''") + "'";
  const powershellLiteral = (value: string) =>
    "'" + value.replaceAll(/['‘’‚‛]/gu, (quote) => quote + quote) + "'";
  const base = origin + "/join/device";
  const temporary = '(tmp="$(mktemp -d)" && trap \'rm -rf -- "$tmp"\' EXIT && ';
  const downloaded = '"$tmp/hitchlet"';
  const install =
    " && chmod +x " +
    downloaded +
    " && sudo " +
    downloaded +
    " install --controller " +
    shellLiteral(origin) +
    (name ? " --name " + shellLiteral(name) : "");
  return {
    linux:
      temporary +
      "wget -qO " +
      downloaded +
      " " +
      shellLiteral(base + "/linux/") +
      '"$(uname -m)"' +
      install +
      ")",
    macos:
      temporary +
      "/usr/bin/curl -fsS " +
      shellLiteral(base + "/macos/") +
      '"$(uname -m)" -o ' +
      downloaded +
      install +
      ")",
    windows:
      "& { $arch = $env:PROCESSOR_ARCHITEW6432; if (!$arch) { $arch = $env:PROCESSOR_ARCHITECTURE }; " +
      "$file = Join-Path $env:TEMP ('hitchlet-' + [guid]::NewGuid() + '.exe'); try { " +
      "irm -UseBasicParsing (" +
      powershellLiteral(base + "/windows/") +
      " + $arch) -OutFile $file -ErrorAction Stop; & $file install --controller " +
      powershellLiteral(origin) +
      (name ? " --name " + powershellLiteral(name) : "") +
      " } finally { Remove-Item -LiteralPath $file -ErrorAction SilentlyContinue } }",
  };
}

function enrollmentError(error: unknown): string {
  if (
    error instanceof ComputeClientError &&
    error.code === "host_enrollment_not_configured"
  )
    return "设备登记需要一个目标机可访问的地址，可在「Hitchlet → 配置」中设置。";
  return managementError(error);
}

/** Shows reusable commands to run on the target device. */
export function HostEnrollmentPanel({
  client,
  disabled,
}: EnrollmentPanelProps) {
  const [name, setName] = React.useState("");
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
  const commands = setup?.deviceOrigin
    ? origin
      ? deviceInstallCommands(origin, name.trim())
      : undefined
    : setup?.scripts
      ? joinCommands(setup.scripts, name.trim())
      : undefined;
  const invalidAddress = Boolean(setup?.deviceOrigin && !origin);
  const unavailable = invalidAddress
    ? "等待可用的 Controller 地址"
    : loadError || disabled
      ? ""
      : "正在载入加入命令…";

  return (
    <section className="admin-card host-enrollment">
      <h3>登记</h3>
      <label className="host-enrollment-name">
        <span>机器名</span>
        <input
          maxLength={120}
          value={name}
          placeholder="默认使用目标机主机名"
          disabled={disabled}
          onChange={(event) => {
            setName(event.target.value);
            setNotice("");
          }}
        />
      </label>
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
      <div className="host-enrollment-commands">
        {platforms.map((platform) => (
          <EnrollmentCommand
            key={platform.id}
            platform={platform}
            value={commands?.[platform.id] ?? ""}
            placeholder={unavailable}
            onCopy={setNotice}
          />
        ))}
      </div>
      {loadError ? <p role="alert">{loadError}</p> : null}
      {loadError ? (
        <button type="button" disabled={disabled} onClick={retrySetup}>
          重试
        </button>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </section>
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
    <section className="admin-card">
      <h3>反注册</h3>
      <div className="workbench-toolbar">
        <button
          type="button"
          disabled={disabled || busy || draining || retired}
          onClick={() => void retire("normal")}
        >
          反注册
        </button>
        <button
          type="button"
          disabled={disabled || busy || retired}
          onClick={() => void retire("force")}
        >
          强制反注册
        </button>
      </div>
      {retired ? (
        <p role="status">已反注册。</p>
      ) : draining ? (
        <p role="status">
          已停止接单，等待{" "}
          {host.state === "draining"
            ? host.pendingAllocations
            : result?.pendingAllocations}{" "}
          项分配归还或回收。
        </p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </section>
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

function SshInventoryFacts({ snapshot }: { readonly snapshot: Snapshot }) {
  return (
    <dl className="workbench-facts">
      <div>
        <dt>系统主机名</dt>
        <dd>{snapshot.name}</dd>
      </div>
      <div>
        <dt>系统</dt>
        <dd>
          {snapshot.version} · {snapshot.architecture}
        </dd>
      </div>
      <div>
        <dt>CPU</dt>
        <dd>
          {snapshot.cpu} · {snapshot.logicalCpu} 核
        </dd>
      </div>
      <div>
        <dt>内存</dt>
        <dd>{snapshot.memoryMiB} MiB</dd>
      </div>
      <div>
        <dt>系统盘</dt>
        <dd>{snapshot.diskMiB} MiB</dd>
      </div>
      {snapshot.dockerEngines?.length ? (
        <div>
          <dt>发现的 Docker Engine</dt>
          <dd>
            <ul>
              {snapshot.dockerEngines.map((engine) => (
                <li key={engine.nativeId}>
                  {engine.source} · {engine.version}
                </li>
              ))}
            </ul>
          </dd>
        </div>
      ) : null}
      <div>
        <dt>采集时间</dt>
        <dd>{new Date(snapshot.collectedAt).toLocaleString()}</dd>
      </div>
    </dl>
  );
}

/** Displays the last SSH inventory for a registered machine. */
export function EnrolledHostInventory({
  client,
  id,
  canWrite,
}: {
  readonly client: Client;
  readonly id: string;
  readonly canWrite: boolean;
}) {
  const [snapshot, setSnapshot] = React.useState<Snapshot>();
  const [lastSeenAt, setLastSeenAt] = React.useState<number>();
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    let current = true;
    async function read() {
      try {
        const inventory = await client.admin.inventory.deviceInventory(id);
        if (current) {
          setSnapshot(inventory.snapshot);
          setLastSeenAt(inventory.lastSeenAtMs);
        }
        return;
      } catch (error) {
        if (
          !(error instanceof ComputeClientError) ||
          error.code !== "not_found"
        )
          return;
      }
      try {
        const inventory = await client.admin.inventory.machineSshInventory(id);
        if (current) setSnapshot(inventory);
      } catch {
        // Machines can be entered in inventory without an enrollment.
      }
    }
    void read();
    return () => {
      current = false;
    };
  }, [client, id]);

  async function refresh(): Promise<void> {
    setBusy(true);
    setMessage("");
    try {
      const inventory =
        await client.admin.inventory.refreshMachineSshInventory(id);
      setSnapshot(inventory.snapshot);
      if (inventory.error)
        setMessage("SSH 重新采集失败，请检查目标机的连接和 SSH 权限。");
    } catch (error) {
      setMessage(managementError(error));
    } finally {
      setBusy(false);
    }
  }

  if (!snapshot || (canWrite && lastSeenAt !== undefined)) return null;
  return (
    <section className="admin-card">
      <div className="workbench-toolbar">
        <h3>{lastSeenAt === undefined ? "SSH 主机库存" : "设备信息"}</h3>
        {canWrite ? (
          <button type="button" disabled={busy} onClick={() => void refresh()}>
            重新采集
          </button>
        ) : null}
      </div>
      {lastSeenAt !== undefined ? (
        <p>最近同步 {new Date(lastSeenAt).toLocaleString()}</p>
      ) : null}
      <SshInventoryFacts snapshot={snapshot} />
      {message ? <p role="alert">{message}</p> : null}
    </section>
  );
}
