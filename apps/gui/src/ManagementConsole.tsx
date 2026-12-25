import React from "react";
import {
  ComputeClientError,
  PreparedManagementRevokeSchema,
  type AuthenticatedPrincipal,
  type HitchletClient,
  type PreparedManagementRevoke,
} from "@hitchlet/sdk";
import { AdminPanel } from "./AdminPanel.js";
import { ArtifactSourceSettings } from "./ArtifactSourceSettings.js";
import {
  managementPrepared,
  saveManagementPrepared,
  forgetManagementPrepared,
} from "./management-prepared.js";
import {
  ManagementTickets,
  type ManagedTicketWorkspace,
} from "./ManagementTickets.js";
import { DailyNodeActions, type FocusedNode } from "./DailyNodeActions.js";
import { InventorySetup } from "./InventorySetup.js";
import { ProfileSetup } from "./ProfileSetup.js";
import { ConsumerSetup } from "./ConsumerSetup.js";
import { ImageSetup } from "./ImageSetup.js";
import {
  Observation,
  managementError,
  managementOutcomeUnknown,
  managementReplayResolved,
  useManagementRead,
  type ManagementUI,
} from "./ManagementUI.js";

type Pending = {
  key: string;
  label: string;
  page: string;
  path?: string;
  recovery?: PreparedManagementRevoke;
};
function parsePending(raw: string | null): Pending[] {
  try {
    if (!raw) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.flatMap((p: unknown) => {
      if (
        !p ||
        typeof p !== "object" ||
        !("key" in p) ||
        typeof p.key !== "string" ||
        !("label" in p) ||
        typeof p.label !== "string"
      )
        return [];
      const recovery = PreparedManagementRevokeSchema.safeParse(
        "recovery" in p ? p.recovery : undefined,
      );
      return [
        {
          key: p.key,
          label: p.label,
          page: "page" in p && typeof p.page === "string" ? p.page : "overview",
          ...("path" in p && typeof p.path === "string"
            ? { path: p.path }
            : {}),
          ...(recovery.success ? { recovery: recovery.data } : {}),
        },
      ];
    });
  } catch {
    return [];
  }
}

const pendingChanges = new EventTarget();

export function ManagementConsole({
  client: sourceClient,
  principal,
  onCredentialIssued,
  connected = true,
  ticketWorkspace,
  nodeOperationsFor,
  resourceInspector,
  initialArtifactSource = false,
  onNodeAdmissionChanged,
  onUnauthorized,
}: {
  client: HitchletClient;
  principal: AuthenticatedPrincipal;
  onCredentialIssued: (token: string) => void;
  connected?: boolean;
  ticketWorkspace?: ManagedTicketWorkspace;
  nodeOperationsFor?: FocusedNode;
  resourceInspector?: boolean;
  initialArtifactSource?: boolean;
  onNodeAdmissionChanged?: () => Promise<void>;
  onUnauthorized?: (error: ComputeClientError) => void;
}) {
  const showArtifactSource = resourceInspector && principal.role === "admin";
  const [tab, setTab] = React.useState(
      showArtifactSource && initialArtifactSource
        ? "sources"
        : ticketWorkspace || resourceInspector
          ? "tickets"
          : "overview",
    ),
    [busy, setBusy] = React.useState(false),
    [message, setMessage] = React.useState("");
  const storageKey = `hitchlet.management.pending.${principal.consumerId}`;
  const readPending = React.useCallback(
    () => sessionStorage.getItem(storageKey),
    [storageKey],
  );
  const subscribePending = React.useCallback(
    (onChange: () => void) => {
      pendingChanges.addEventListener(storageKey, onChange);
      return () => pendingChanges.removeEventListener(storageKey, onChange);
    },
    [storageKey],
  );
  const savedPending = React.useSyncExternalStore(
    subscribePending,
    readPending,
  );
  const pending = React.useMemo(
    () => parsePending(savedPending),
    [savedPending],
  );
  const updatePending = React.useCallback(
    (update: (records: Pending[]) => Pending[]) => {
      const records = update(parsePending(readPending()));
      sessionStorage.setItem(storageKey, JSON.stringify(records));
      pendingChanges.dispatchEvent(new Event(storageKey));
    },
    [readPending, storageKey],
  );
  const removePending = React.useCallback(
    (key: string) =>
      updatePending((records) =>
        records.filter((record) => record.key !== key),
      ),
    [updatePending],
  );
  const discard = React.useCallback(
    (key: string) => {
      try {
        forgetManagementPrepared(principal.consumerId, key);
      } catch {
        // Preserve an unreadable fail-closed store; the pending hint still clears.
      }
      try {
        removePending(key);
      } catch {
        // Storage failures must not hide the original command failure.
      }
    },
    [principal.consumerId, removePending],
  );
  const reportFailure = React.useCallback(
    (e: unknown) => {
      if (e instanceof ComputeClientError && e.statusCode === 401)
        onUnauthorized?.(e);
      setMessage(managementError(e));
    },
    [onUnauthorized],
  );
  const commandFailed = React.useCallback(
    (key: string, error: unknown) => {
      if (!managementOutcomeUnknown(error)) discard(key);
    },
    [discard],
  );
  const lock = React.useRef(new Set<string>()),
    mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const client = React.useMemo(
    () =>
      sourceClient.withManagementPreparation(
        (command) => {
          saveManagementPrepared(principal.consumerId, command);
          const path = `${command.method} ${command.path}`;
          updatePending((records) =>
            records.some((record) => record.key === command.idempotencyKey)
              ? records.map((record) =>
                  record.key === command.idempotencyKey
                    ? { ...record, path }
                    : record,
                )
              : [
                  ...records,
                  {
                    key: command.idempotencyKey,
                    label: path,
                    page: "maintenance",
                    path,
                  },
                ],
          );
        },
        (key) => {
          discard(key);
        },
      ),
    [sourceClient, principal.consumerId, updatePending, discard],
  );
  const showOverview =
    !resourceInspector && !ticketWorkspace && !nodeOperationsFor;
  const load = React.useCallback(async () => {
    return showOverview ? client.admin.management.overview() : null;
  }, [client, showOverview]);
  const overview = useManagementRead(load);
  React.useEffect(() => {
    const failure = overview.failure;
    if (failure instanceof ComputeClientError && failure.statusCode === 401)
      onUnauthorized?.(failure);
  }, [overview.failure, onUnauthorized]);
  const canWrite =
    ["admin", "operator"].includes(principal.role) &&
    principal.scopes.includes("tickets:revoke");
  const disabled = !canWrite || !connected;
  const action: ManagementUI["action"] = async (label, work, recovery) => {
    if (disabled || lock.current.has(label)) return false;
    // Prepared DTOs use the exact request fence; one-shot commands retain their
    // original target-bearing intent label because they cannot be safely replayed.
    if (
      !recovery &&
      parsePending(readPending()).some(
        (p) => p.label === label && !p.path && !p.recovery,
      )
    ) {
      setMessage(
        "这项原命令尚未确认。先检查原回执和目标状态；其他回收与维护仍可操作。",
      );
      return false;
    }
    setBusy(true);
    setMessage("");
    const record = {
      key: crypto.randomUUID(),
      label,
      page: tab,
      ...(recovery ? { recovery } : {}),
    };
    lock.current.add(label);
    try {
      updatePending((records) => [...records, record]);
      await work(record.key);
      discard(record.key);
      if (mounted.current) {
        setMessage("请求已由服务端确认；以刷新后的状态和清理证据为准。");
        void overview.refresh();
      }
      return true;
    } catch (e) {
      const unknown = managementOutcomeUnknown(e);
      if (!unknown) discard(record.key);
      if (mounted.current) {
        if (unknown)
          setMessage(
            "结果未知。保存原命令键，仅阻止重复该意图；无关回收与维护仍可操作。",
          );
        else reportFailure(e);
      }
      return false;
    } finally {
      lock.current.delete(label);
      if (mounted.current) setBusy(lock.current.size > 0);
    }
  };
  const savedRequest = (key: string) => {
    try {
      return managementPrepared(principal.consumerId).find(
        (c) => c.idempotencyKey === key,
      );
    } catch {
      return undefined;
    }
  };
  const ui: ManagementUI = { client, principal, disabled, action };
  const requestPath = (record: Pending) => {
    const command = savedRequest(record.key);
    return command ? `${command.method} ${command.path}` : record.path;
  };
  const resolve = async (record: Pending) => {
    try {
      const receipt = (await client.admin.management.commandReceipts()).find(
        (r) => r.key === record.key,
      );
      if (receipt?.state === "completed") {
        discard(record.key);
        setMessage(
          `原命令返回 HTTP ${receipt.status}。刷新对应目录核对结果；受理不等于实际清理完成。`,
        );
        void overview.refresh();
      } else {
        if (receipt)
          updatePending((records) =>
            records.map((p) =>
              p.key === record.key ? { ...p, path: receipt.path } : p,
            ),
          );
        setMessage(
          "原命令仍未知。到对应目录和原持久操作核对真实状态；禁止据超时推断未创建。只有查实后才记录人工调查；不会把unknown改成成功或释放Claim。凭据签发需先读凭据元数据并轮换。",
        );
      }
    } catch (e) {
      reportFailure(e);
    }
  };
  const review = async (record: Pending) => {
    const path = requestPath(record);
    if (!path) {
      await resolve(record);
      return;
    }
    const evidenceTargetId = window.prompt(
      "输入已查实的原 Operation/资源 UUID（从目录/原操作复制），此动作仅记录调查，不确认成功、不执行任何资源变更。",
    );
    if (!evidenceTargetId) return;
    const reason = window.prompt(
      "记录调查证据与处理结论（至少10字）。只有实际结果已查实后才结束本地等待；未查实请取消。",
    );
    if (!reason) return;
    try {
      await client.admin.management.reviewCommand({
        key: record.key,
        path,
        evidenceTargetId,
        reason,
      });
      discard(record.key);
      setMessage(
        "人工调查已审计。原命令真实状态未被改写，原键仍不能重复执行；请继续使用已查实的资源/Operation处理后续工作。",
      );
    } catch (e) {
      reportFailure(e);
    }
  };
  return (
    <section
      className={
        resourceInspector
          ? "admin-section resource-settings"
          : ticketWorkspace || nodeOperationsFor
            ? "workbench-section"
            : "admin-section"
      }
      aria-label={
        ticketWorkspace
          ? "授权范围的 Ticket"
          : nodeOperationsFor
            ? "节点维护"
            : "完整管理工作台"
      }
    >
      {!ticketWorkspace && !nodeOperationsFor ? (
        <>
          {!resourceInspector ? (
            <>
              <h2>管理工作台 · {principal.role}</h2>
              <p>
                Docker 底座由人工常开维护 · shared_kernel · scratch best_effort
                · offline unsupported ·
                原生电源默认关闭，逐机资格见机器面板。可信 Agent
                部署和能力取证先按接入手册完成。
              </p>
            </>
          ) : null}
          {showOverview ? (
            <Observation at={overview.at} error={overview.error} />
          ) : null}
          <nav className="management-tabs" aria-label="管理页面">
            {[
              ...(showOverview ? [["overview", "总览"]] : []),
              ["tickets", "Ticket 与操作"],
              ...(principal.role === "admin"
                ? [
                    ...(showArtifactSource ? [["sources", "制品源"]] : []),
                    ["inventory", "后端与节点"],
                    ["profiles", "网络与存储"],
                    ["consumers", "消费者与配额"],
                    ["images", "镜像登记"],
                    ["maintenance", "验证、机器与系统维护"],
                  ]
                : []),
            ].map(([id, label]) => (
              <button
                key={id}
                aria-pressed={tab === id}
                onClick={() => setTab(id!)}
              >
                {label}
              </button>
            ))}
          </nav>
        </>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
      {pending.map((record) => (
        <div className="error-banner" key={record.key}>
          <b>待调查：{record.label}</b>
          <button
            disabled={disabled || busy || !savedRequest(record.key)}
            onClick={() => {
              const command = savedRequest(record.key);
              if (command)
                void client.admin
                  .resumeManagement(command)
                  .then(() => {
                    discard(record.key);
                    setMessage(
                      "已按原方法、原body、原CAS和原key恢复。请刷新实际状态。",
                    );
                  })
                  .catch((e) => {
                    if (managementReplayResolved(e)) discard(record.key);
                    reportFailure(e);
                  });
            }}
          >
            按保存的原请求恢复
          </button>
          <p>
            原 key {record.key} ·{" "}
            {requestPath(record) ?? "点击检查以读取原路径"}
            ；刷新保留，不会自动重发。
          </p>
          <button
            disabled={!connected || busy}
            onClick={() => {
              if (!ticketWorkspace && !nodeOperationsFor)
                setTab(
                  !showOverview && record.page === "overview"
                    ? "tickets"
                    : record.page,
                );
              void resolve(record);
            }}
          >
            {ticketWorkspace || nodeOperationsFor
              ? "检查原命令回执"
              : "检查原命令回执 / 转到原页面"}
          </button>
          <button
            disabled={disabled || busy || !record.recovery}
            onClick={() => {
              if (record.recovery)
                void client.admin.management
                  .revoke(
                    record.recovery.ticketId,
                    record.recovery.body,
                    record.key,
                  )
                  .then(() => {
                    discard(record.key);
                    setMessage("已用原key恢复撤销；请刷新Ticket与清理状态。");
                  })
                  .catch((e) => {
                    if (managementReplayResolved(e)) discard(record.key);
                    reportFailure(e);
                  });
            }}
          >
            按原键恢复Ticket撤销
          </button>
          <button
            disabled={disabled || busy || !requestPath(record)}
            onClick={() => void review(record)}
          >
            已查实原目标，记录人工调查
          </button>
          <p>
            未知意图禁止重复。无关回收、备份和维护继续可用。人工调查只是审计确认，不是后端成功证据。
          </p>
        </div>
      ))}
      {nodeOperationsFor || (!ticketWorkspace && tab === "tickets") ? (
        <DailyNodeActions
          {...ui}
          focused={nodeOperationsFor}
          onAdmissionChanged={onNodeAdmissionChanged}
        />
      ) : null}
      {showOverview && tab === "overview" && overview.data ? (
        <>
          <div className="admin-grid">
            {Object.entries(overview.data.phases).map(([phase, count]) => (
              <button key={phase} onClick={() => setTab("tickets")}>
                {phase}：{count} · 查看 Ticket
              </button>
            ))}
            <button onClick={() => setTab("tickets")}>
              清理阻塞 {overview.data.cleanupBlocked} / 未知操作{" "}
              {overview.data.unknownOperations}
            </button>
          </div>
          <div className="admin-grid">
            {overview.data.machines.map((m) => (
              <article className="admin-card" key={m.id}>
                <b>
                  {m.name} · {m.admission} · 电源账本 {m.observedPower}
                </b>
                <p>
                  总预算 {m.capacity.cpuMillis}m / {m.capacity.memoryMiB} MiB /{" "}
                  {m.capacity.scratchMiB} MiB · 已占 {m.claimed.cpuMillis}m /{" "}
                  {m.claimed.memoryMiB} MiB / {m.claimed.scratchMiB} MiB ·
                  系统保留 {m.systemReserve.cpuMillis}m /{" "}
                  {m.systemReserve.memoryMiB} MiB
                </p>
                {m.nodes.map((n) => (
                  <p key={n.id}>
                    {n.name} · {n.admission}/{n.health} ·{" "}
                    {n.canAdmit ? "可进入准入裁决" : "禁止新准入"} · 预算余量{" "}
                    {n.available.cpuMillis}m / {n.available.memoryMiB} MiB /{" "}
                    {n.available.scratchMiB} MiB · {n.reasons.join("、")}
                  </p>
                ))}
              </article>
            ))}
          </div>
          <h3>初始化与接入清单</h3>
          <ol>
            <li>
              已登记的引擎连接：{overview.data.initialization.connections}
            </li>
            <li>
              登记保守预算 Machine / Node：
              {overview.data.initialization.machines} /{" "}
              {overview.data.initialization.nodes}
            </li>
            <li>通过可信 CLI 部署 Agent、录入秘密版本并取证</li>
            <li>
              创建授权 profiles；验证并发布镜像：
              {overview.data.initialization.publishedVersions}
            </li>
            <li>为消费者配置配额和目录授权；申请、接用、续租及归还试租</li>
          </ol>
          <p>
            容量、依赖、Host人与电源未知观测见「验证、机器与系统维护」中的机器页；未知不表示零占用。
          </p>
        </>
      ) : null}
      {ticketWorkspace ? (
        <ManagementTickets
          {...ui}
          workspace={ticketWorkspace}
          onUnauthorized={onUnauthorized}
        />
      ) : !nodeOperationsFor && tab === "tickets" ? (
        <ManagementTickets {...ui} onUnauthorized={onUnauthorized} />
      ) : null}
      {tab === "inventory" ? <InventorySetup {...ui} /> : null}
      {tab === "profiles" ? <ProfileSetup {...ui} /> : null}
      {tab === "consumers" ? (
        <ConsumerSetup
          {...ui}
          onCredentialIssued={onCredentialIssued}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
      {tab === "images" ? <ImageSetup {...ui} /> : null}
      {showArtifactSource && tab === "sources" ? (
        <ArtifactSourceSettings
          client={sourceClient.artifactSources}
          disabled={disabled}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
      {tab === "maintenance" ? (
        <AdminPanel
          client={client}
          principal={principal}
          onCredentialIssued={onCredentialIssued}
          connected={connected}
          onUnauthorized={onUnauthorized}
          onCommandFailed={commandFailed}
        />
      ) : null}
    </section>
  );
}
