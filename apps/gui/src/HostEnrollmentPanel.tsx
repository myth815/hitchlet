import React from "react";
import { managementError, type ManagementUI } from "./ManagementUI.js";

type Client = ManagementUI["client"];
type Status = Awaited<
  ReturnType<Client["admin"]["inventory"]["hostEnrollment"]>
>;
type Invitation = Awaited<
  ReturnType<Client["admin"]["inventory"]["startHostEnrollment"]>
>;
type Mode = "local" | "remote";

interface EnrollmentPanelProps {
  readonly client: Client;
  readonly disabled: boolean;
  readonly onCreated: (id: string) => void;
}

const stageLabel: Record<Status["stage"], string> = {
  waiting: "等待首次连接",
  initializing: "正在初始化 SSH",
  verifying: "正在验证 SSH 与读取库存",
  managed: "已纳管",
};
const errors: Record<NonNullable<Status["error"]>, string> = {
  bootstrap_failed:
    "初始化未完成。检查 SSH 身份、管理员权限和目标机到 Controller 的 HTTPS 路径后，可沿原接入重试。",
  ssh_unreachable:
    "目标机已报告准备完成。请检查 Controller 回连的地址、SSH 权限或防火墙后重新验证。",
  expired: "加入邀请已过期。",
};

/** Two administrator entry points backed by a single host enrollment record. */
export function HostEnrollmentPanel({
  client,
  disabled,
  onCreated,
}: EnrollmentPanelProps) {
  const [mode, setMode] = React.useState<Mode>("local");
  const [name, setName] = React.useState("");
  const [invitation, setInvitation] = React.useState<Invitation>();
  const [status, setStatus] = React.useState<Status>();
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [host, setHost] = React.useState("");
  const [port, setPort] = React.useState("22");
  const [username, setUsername] = React.useState("");
  const [fingerprint, setFingerprint] = React.useState("");
  const [method, setMethod] = React.useState<"password" | "key">("key");
  const [credential, setCredential] = React.useState("");
  const [passphrase, setPassphrase] = React.useState("");
  const operation = React.useRef<string>(crypto.randomUUID());

  React.useEffect(() => {
    if (
      !invitation ||
      status?.stage === "managed" ||
      status?.error === "expired"
    )
      return;
    let active = true;
    const refresh = () => {
      void client.admin.inventory
        .hostEnrollment(invitation.id)
        .then((value) => {
          if (active) setStatus(value);
        })
        .catch(() => undefined);
    };
    const timer = window.setInterval(refresh, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [client, invitation, status?.stage, status?.error]);

  async function submit(
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (disabled || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const entry =
        invitation ??
        (await client.admin.inventory.startHostEnrollment({
          id: operation.current,
          ...(name.trim() ? { name: name.trim() } : {}),
        }));
      setInvitation(entry);
      setStatus(entry);
      if (mode === "remote") {
        const state = await client.admin.inventory.runHostEnrollment(entry.id, {
          host: host.trim(),
          port: Number(port),
          username: username.trim(),
          fingerprint: fingerprint.trim(),
          authentication:
            method === "key"
              ? {
                  kind: "key",
                  privateKey: credential,
                  ...(passphrase ? { passphrase } : {}),
                }
              : { kind: "password", password: credential },
        });
        setStatus(state);
        setCredential("");
        setPassphrase("");
      }
    } catch (error) {
      setNotice(managementError(error));
    } finally {
      setBusy(false);
    }
  }

  async function verify(): Promise<void> {
    if (!invitation || busy) return;
    setBusy(true);
    setNotice("");
    try {
      setStatus(
        await client.admin.inventory.verifyHostEnrollment(invitation.id),
      );
    } catch (error) {
      setNotice(managementError(error));
    } finally {
      setBusy(false);
    }
  }

  async function renew(): Promise<void> {
    setBusy(true);
    setNotice("");
    try {
      const fresh = await client.admin.inventory.startHostEnrollment({
        id: operation.current,
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      setInvitation(fresh);
      setStatus(fresh);
    } catch (error) {
      setNotice(managementError(error));
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("已复制命令");
    } catch {
      setNotice("请从命令框手动复制");
    }
  }

  const done = status?.stage === "managed";
  const editing =
    !done &&
    (!invitation ||
      (mode === "remote" &&
        (status?.stage === "waiting" ||
          status?.error === "bootstrap_failed" ||
          (status?.stage === "initializing" && !status.bootstrapRunning))));
  const sh =
    invitation &&
    'curl -fsS "' +
      invitation.scripts.sh +
      '" -o RegisterMachine.sh && sudo sh ./RegisterMachine.sh';
  const cmd =
    invitation &&
    'curl.exe -fsS "' +
      invitation.scripts.cmd +
      '" -o RegisterMachine.cmd && RegisterMachine.cmd';

  return (
    <section className="admin-card">
      {!invitation ? (
        <nav className="management-tabs" aria-label="主机接入方式">
          <button
            type="button"
            aria-pressed={mode === "local"}
            onClick={() => setMode("local")}
          >
            在目标机执行
          </button>
          <button
            type="button"
            aria-pressed={mode === "remote"}
            onClick={() => setMode("remote")}
          >
            由 Controller 代执行
          </button>
        </nav>
      ) : null}
      {editing ? (
        <form onSubmit={(event) => void submit(event)}>
          <fieldset disabled={disabled || busy}>
            {!invitation ? (
              <label>
                主机显示名{" "}
                <input
                  maxLength={120}
                  value={name}
                  placeholder="默认使用目标机主机名"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
            ) : null}
            {mode === "remote" ? (
              <>
                <label>
                  SSH 地址{" "}
                  <input
                    required
                    value={host}
                    onChange={(event) => setHost(event.target.value)}
                  />
                </label>
                <label>
                  SSH 端口{" "}
                  <input
                    required
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                  />
                </label>
                <label>
                  管理员用户名{" "}
                  <input
                    required
                    value={username}
                    autoComplete="off"
                    onChange={(event) => setUsername(event.target.value)}
                  />
                </label>
                <label>
                  SSH 主机指纹{" "}
                  <input
                    required
                    placeholder="SHA256:…"
                    value={fingerprint}
                    onChange={(event) => setFingerprint(event.target.value)}
                  />
                </label>
                <label>
                  首次连接凭据{" "}
                  <select
                    value={method}
                    onChange={(event) => {
                      setMethod(
                        event.target.value === "password" ? "password" : "key",
                      );
                      setCredential("");
                      setPassphrase("");
                    }}
                  >
                    <option value="key">私钥</option>
                    <option value="password">密码</option>
                  </select>
                </label>
                {method === "key" ? (
                  <>
                    <label>
                      SSH 私钥{" "}
                      <textarea
                        required
                        value={credential}
                        autoComplete="off"
                        onChange={(event) => setCredential(event.target.value)}
                      />
                    </label>
                    <label>
                      私钥口令{" "}
                      <input
                        type="password"
                        value={passphrase}
                        autoComplete="off"
                        onChange={(event) => setPassphrase(event.target.value)}
                      />
                    </label>
                  </>
                ) : (
                  <label>
                    首次连接密码{" "}
                    <input
                      required
                      type="password"
                      value={credential}
                      autoComplete="off"
                      onChange={(event) => setCredential(event.target.value)}
                    />
                  </label>
                )}
              </>
            ) : null}
            <button>
              {mode === "local"
                ? "生成加入命令"
                : invitation
                  ? "重试原接入"
                  : "连接并初始化"}
            </button>
          </fieldset>
        </form>
      ) : null}
      {status ? <p role="status">{stageLabel[status.stage]}</p> : null}
      {status?.error ? <p role="alert">{errors[status.error]}</p> : null}
      {mode === "local" &&
      invitation &&
      !done &&
      status?.error !== "expired" &&
      sh &&
      cmd ? (
        <>
          <label>
            Linux / macOS <textarea readOnly value={sh} />
          </label>
          <button
            type="button"
            className="quiet-button"
            onClick={() => void copy(sh)}
          >
            复制 Shell 命令
          </button>
          <label>
            Windows 管理员命令提示符 <textarea readOnly value={cmd} />
          </label>
          <button
            type="button"
            className="quiet-button"
            onClick={() => void copy(cmd)}
          >
            复制 Windows 命令
          </button>
        </>
      ) : null}
      {status?.error === "ssh_unreachable" ? (
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => void verify()}
        >
          重新验证 SSH
        </button>
      ) : null}
      {status?.error === "expired" ? (
        <button
          type="button"
          disabled={disabled || busy}
          onClick={() => void renew()}
        >
          生成新邀请
        </button>
      ) : null}
      {status?.snapshot ? (
        <SshInventoryFacts snapshot={status.snapshot} />
      ) : null}
      {status?.machineId ? (
        <button
          type="button"
          onClick={() => status.machineId && onCreated(status.machineId)}
        >
          在拓扑中定位主机
        </button>
      ) : null}
      {notice ? <p role="status">{notice}</p> : null}
    </section>
  );
}

function SshInventoryFacts({
  snapshot,
}: {
  readonly snapshot: NonNullable<Status["snapshot"]>;
}) {
  return (
    <dl className="workbench-facts">
      <div>
        <dt>主机</dt>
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
      <div>
        <dt>采集时间</dt>
        <dd>{new Date(snapshot.collectedAt).toLocaleString()}</dd>
      </div>
    </dl>
  );
}

/** Keeps the verified inventory available after the enrollment tab closes. */
export function EnrolledHostInventory({
  client,
  id,
  canWrite,
}: {
  readonly client: Client;
  readonly id: string;
  readonly canWrite: boolean;
}) {
  const [observation, setObservation] = React.useState<Status>();
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    let current = true;
    async function read() {
      try {
        const view = await client.admin.inventory.hostEnrollment(id);
        if (current) setObservation(view);
      } catch {
        // Older inventory records may have been registered without this workflow.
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
      const view = await client.admin.inventory.verifyHostEnrollment(id);
      setObservation(view);
      if (view.error) setMessage(errors[view.error]);
    } catch (error) {
      setMessage(managementError(error));
    } finally {
      setBusy(false);
    }
  }

  if (!observation?.snapshot) return null;
  return (
    <section className="admin-card">
      <div className="workbench-toolbar">
        <h3>SSH 主机库存</h3>
        {canWrite ? (
          <button type="button" disabled={busy} onClick={() => void refresh()}>
            重新采集
          </button>
        ) : null}
      </div>
      <SshInventoryFacts snapshot={observation.snapshot} />
      {message ? <p role="alert">{message}</p> : null}
    </section>
  );
}
