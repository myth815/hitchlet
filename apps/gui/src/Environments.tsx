import { LeaseRemoteSessions } from "./DeviceRemoteDesktop.js";
import { SmartPlugs } from "./SmartPlugs.js";
import {
  ArchivedHostCleanup,
  HostEnrollmentPanel,
} from "./HostEnrollmentPanel.js";
import { ControllerAddressSettings } from "./ControllerAddressSettings.js";
import { PublicCloudPanel } from "./PublicCloudPanel.js";
import { LeasePerformance } from "./LeasePerformance.js";
import React from "react";
import {
  ComputeClientError,
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
  type AuthenticatedPrincipal,
  type EnvironmentView,
  type PublicCloudAccount,
  type HitchletClient,
} from "@hitchlet/sdk";
import {
  capacity,
  cleanupLabel,
  dateLabel,
  environmentStatus,
  operationNames,
  operationStates,
  phaseLabel,
} from "./format.js";
import {
  ResourceTopologyCanvas,
  type HitchletConnection,
} from "./ResourceTopologyCanvas.js";
import {
  hitchletRootKey,
  installationRoot,
  resourceTopology,
  type TopologyEntry,
} from "./resource-topology-model.js";
import { InspectorSections, ResourceInspector } from "./ResourceInspector.js";
import {
  PlatformCapacity,
  TopologyResourceInspector,
  type NodeActions,
} from "./TopologyResourceInspector.js";
import {
  Observation,
  rethrowUnauthorized,
  useManagementRead,
} from "./ManagementUI.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
  type WorkspaceRoute,
} from "./workspace-route.js";

type Machine = Awaited<ReturnType<HitchletClient["admin"]["machines"]>>[number];
const noMachines: readonly Machine[] = [];
const noCloudAccounts: readonly PublicCloudAccount[] = [];

/** Displays return progress independently of the environment's technical state. */
function environmentReturnLabel(environment: EnvironmentView): string {
  const progress = environment.lifecycle?.returnProgress;
  if (progress === undefined) return "状态未提供";
  if (progress === EnvironmentReturnProgress.NotRequested)
    return "尚未开始归还";
  return cleanupLabel(progress);
}

/**
 * Chooses a presentation tone from the server's lifecycle.
 * @param environment - Environment returned by the API.
 * @returns The tone used by a status badge.
 */
function environmentStatusTone(
  environment: EnvironmentView,
): "success" | "danger" | "neutral" {
  const lifecycle = environment.lifecycle;
  if (lifecycle?.returnProgress === EnvironmentReturnProgress.Blocked)
    return "danger";
  if (lifecycle?.availability === EnvironmentAvailability.Available)
    return "success";
  return "neutral";
}

interface TicketEnvironmentSectionProps {
  readonly client: HitchletClient;
  readonly canAccess?: boolean;
  readonly ticketId: string;
  readonly environmentId: string | null | undefined;
  readonly refreshRevision: number;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}

/**
 * Shows the environment and tool state associated with the current Ticket.
 * @param props - The read client, current Ticket and allocation IDs, and refresh signals.
 * @returns The inline Ticket environment section.
 */
export function TicketEnvironmentSection({
  client,
  canAccess,
  ticketId,
  environmentId,
  refreshRevision,
  onUnauthorized,
}: TicketEnvironmentSectionProps) {
  const load = React.useCallback(
    (): Promise<EnvironmentView | null> =>
      environmentId
        ? client.environments.get(environmentId)
        : Promise.resolve(null),
    [client, environmentId],
  );
  const snapshot = useManagementRead(load);
  React.useEffect(() => {
    if (
      snapshot.failure instanceof ComputeClientError &&
      snapshot.failure.statusCode === 401
    )
      onUnauthorized(snapshot.failure);
  }, [snapshot.failure, onUnauthorized]);
  React.useEffect(() => {
    if (refreshRevision > 0) void snapshot.refresh();
  }, [refreshRevision, snapshot.refresh]);
  const entry =
    snapshot.data?.id === environmentId && snapshot.data?.ticketId === ticketId
      ? snapshot.data
      : null;
  const status = entry ? environmentStatus(entry) : null;
  const operation = entry?.latestOperation;
  return (
    <section
      className="workbench-section"
      aria-label="环境与存储"
      data-environment-id={entry?.id}
    >
      <div className="workbench-toolbar">
        <h3>环境与存储</h3>
        {environmentId ? (
          <button
            type="button"
            className="quiet-button"
            onClick={() => void snapshot.refresh()}
          >
            刷新环境
          </button>
        ) : null}
      </div>
      {environmentId ? null : (
        <p className="muted">这张 Ticket 暂无关联环境。</p>
      )}
      {snapshot.error ? (
        <Observation at={snapshot.at} error={snapshot.error} />
      ) : !entry && environmentId ? (
        snapshot.data ? (
          <p className="error-inline" role="alert">
            无法确认这个环境与当前 Ticket 的关联。
          </p>
        ) : (
          <p role="status">正在读取环境…</p>
        )
      ) : null}
      {entry ? (
        <>
          <dl className="workbench-facts">
            <div>
              <dt>交付环境</dt>
              <dd>
                {entry.name} ·{" "}
                {entry.environmentType === "vm" ? "虚拟机" : "容器"} ·{" "}
                {entry.guestOs} · {entry.architecture}
              </dd>
            </div>
            <div>
              <dt>实际状态</dt>
              <dd>
                <span
                  className="workbench-badge"
                  data-tone={environmentStatusTone(entry)}
                >
                  {status}
                </span>
              </dd>
            </div>
            {entry.resources ? (
              <div>
                <dt>申请额度</dt>
                <dd>{capacity(entry.resources.request)}</dd>
              </div>
            ) : null}
            {operation ? (
              <div>
                <dt>最近操作</dt>
                <dd>
                  {operationNames[operation.kind] ?? "环境操作"} ·{" "}
                  {operationStates[operation.state]} ·{" "}
                  {dateLabel(operation.updatedAt)}
                </dd>
              </div>
            ) : null}
          </dl>
          <EnvironmentStorage entry={entry} />
          {canAccess && <WindowsConsole client={client} entry={entry} />}
        </>
      ) : null}
      {environmentId ? (
        <LeasePerformance key={ticketId} client={client} ticketId={ticketId} />
      ) : null}
    </section>
  );
}

/**
 * Presents the storage paths recorded for an allocation.
 * @param entry - The allocated environment being inspected.
 * @returns Recorded or historical storage paths.
 */
function EnvironmentStorage({ entry }: { readonly entry: EnvironmentView }) {
  return (
    <>
      {entry.storage.length ? (
        <>
          {entry.lifecycle?.phase === EnvironmentPhase.Released ? (
            <p className="muted">归还前的外部存储挂载</p>
          ) : null}
          <ul aria-label="外部存储挂载">
            {entry.storage.map((mount) => (
              <li key={mount.mountPath}>
                <code>{mount.mountPath}</code> ·{" "}
                {mount.mode === "read_only" ? "只读" : "读写"}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">没有外部存储挂载。</p>
      )}
    </>
  );
}

/** Render the environment list independently of the Ticket lifecycle list. */
export function EnvironmentWorkspace({
  client,
  principal,
  route,
  navigate,
  allowTopology,
  refreshRevision,
  onUnauthorized,
}: {
  client: HitchletClient;
  principal: AuthenticatedPrincipal;
  route: WorkspaceRoute;
  navigate: Navigate;
  allowTopology: boolean;
  refreshRevision: number;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const scope = allowTopology && route.managed ? "managed" : "own";
  const kind = route.environmentFilter;
  const unauthorized = React.useCallback(
    (error: unknown): never => rethrowUnauthorized(error, onUnauthorized),
    [onUnauthorized],
  );
  const load = React.useCallback(
    () =>
      client.environments
        .list({
          scope,
          ...(kind === "all" ? {} : { filter: kind }),
          ...(route.cursor ? { cursor: route.cursor } : {}),
        })
        .catch(unauthorized),
    [client, scope, kind, route.cursor, unauthorized],
  );
  const list = useManagementRead(load);
  const detailLoad = React.useCallback(
    () =>
      route.id
        ? client.environments.get(route.id).catch(unauthorized)
        : Promise.resolve(null),
    [client, route.id, unauthorized],
  );
  const detail = useManagementRead(detailLoad);
  React.useEffect(() => {
    if (refreshRevision > 0) {
      void list.refresh();
      void detail.refresh();
    }
  }, [refreshRevision, list.refresh, detail.refresh]);
  const entry = detail.data?.id === route.id ? detail.data : null;
  const href = (id: string | null, cursor: string | null = route.cursor) =>
    workspaceHref("environments", id, {
      ...(scope === "managed" ? { scope } : {}),
      cursor,
      ...(kind !== "active" ? { show: kind } : {}),
    });
  const items = list.data?.items ?? [];
  return (
    <div className="workbench-grid">
      <section className="workbench-list" aria-label="环境列表">
        <div className="workbench-toolbar">
          <h2>{scope === "own" ? "我的环境" : "纳管环境"}</h2>
          <button className="quiet-button" onClick={() => void list.refresh()}>
            刷新列表
          </button>
        </div>
        <label>
          显示
          <select
            aria-label="环境筛选"
            value={kind}
            onChange={(event) => {
              const value = event.target.value;
              navigate(
                workspaceHref("environments", route.id, {
                  ...(scope === "managed" ? { scope } : {}),
                  ...(value !== "active" ? { show: value } : {}),
                }),
              );
            }}
          >
            <option value="active">未归还</option>
            <option value="all">全部环境</option>
            <option value="vm">虚拟机</option>
            <option value="container">容器</option>
          </select>
        </label>
        {list.error ? (
          <p className="error-inline" role="alert">
            {list.error}
          </p>
        ) : null}
        {!list.data && !list.error ? <p role="status">正在读取环境…</p> : null}
        {list.data && !items.length ? (
          <p className="workbench-empty">当前范围没有符合筛选的环境。</p>
        ) : null}
        {items.map((item) => (
          <a
            className="workbench-record"
            key={item.id}
            href={href(item.id)}
            onClick={(event) => followWorkspaceLink(event, navigate)}
            aria-current={route.id === item.id ? "page" : undefined}
          >
            <strong>{item.name}</strong>
            <small>
              {item.environmentType === "vm" ? "虚拟机" : "容器"} ·{" "}
              {environmentStatus(item)} · {item.id.slice(0, 8)}
            </small>
          </a>
        ))}
        {route.cursor ? (
          <a
            className="workbench-link"
            href={href(route.id, null)}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            返回首页
          </a>
        ) : null}
        {list.data?.nextCursor ? (
          <a
            className="workbench-link"
            href={href(route.id, list.data.nextCursor)}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            下一页
          </a>
        ) : null}
      </section>
      {route.id && detail.error ? (
        <p className="workbench-detail error-inline" role="alert">
          {detail.error}
        </p>
      ) : entry ? (
        <EnvironmentDetail
          client={client}
          principal={principal}
          entry={entry}
          allowTopology={allowTopology}
          navigate={navigate}
          onUnauthorized={onUnauthorized}
        />
      ) : (
        <div className="workbench-detail workbench-empty">
          {route.id ? "正在读取环境详情…" : "从列表选择一个环境查看详情。"}
        </div>
      )}
    </div>
  );
}

function EnvironmentDetail({
  client,
  principal,
  entry,
  allowTopology,
  navigate,
  onUnauthorized,
}: {
  client: HitchletClient;
  principal: AuthenticatedPrincipal;
  entry: EnvironmentView;
  allowTopology: boolean;
  navigate: Navigate;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const ticketHref = entry.ticketId
    ? workspaceHref("tickets", entry.ticketId, {
        ...(entry.ticketConsumerId !== principal.consumerId
          ? { scope: "managed" }
          : {}),
      })
    : null;
  const topologyHref = workspaceHref("environments", null, {
    view: "topology",
    nodeId: entry.nodeId,
    allocationId: entry.id,
  });
  const returned = entry.lifecycle
    ? entry.lifecycle.phase === EnvironmentPhase.Released
    : entry.ticketPhase === "released";
  return (
    <article
      className="workbench-detail"
      aria-label="环境详情"
      data-environment-id={entry.id}
    >
      <div className="workbench-toolbar">
        <h2>{entry.name}</h2>
        <span
          className="workbench-badge"
          data-tone={environmentStatusTone(entry)}
        >
          {environmentStatus(entry)}
        </span>
      </div>
      <div className="workbench-actions">
        {ticketHref ? (
          <a
            className="workbench-link"
            href={ticketHref}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            查看 Ticket
          </a>
        ) : null}
        {allowTopology && entry.nodeId && !returned ? (
          <a
            className="workbench-link"
            href={topologyHref}
            onClick={(event) => followWorkspaceLink(event, navigate)}
          >
            定位资源拓扑
          </a>
        ) : null}
      </div>
      <dl className="workbench-facts">
        <div>
          <dt>环境 ID</dt>
          <dd>
            <code>{entry.id}</code>
          </dd>
        </div>
        <div>
          <dt>归属</dt>
          <dd>
            {entry.kind === "infrastructure" && entry.ticketId
              ? "Hitchlet 租用"
              : entry.kind === "infrastructure"
                ? "平台环境"
                : "Ticket 租用"}
          </dd>
        </div>
        <div>
          <dt>实际状态</dt>
          <dd>
            {environmentStatus(entry)} · 代次 {entry.generation}
          </dd>
        </div>
        <div>
          <dt>Ticket 阶段</dt>
          <dd>
            {entry.ticketPhase ? phaseLabel(entry.ticketPhase) : "平台环境"}
          </dd>
        </div>
        <div>
          <dt>归还确认</dt>
          <dd>{environmentReturnLabel(entry)}</dd>
        </div>
        <div>
          <dt>租约到期</dt>
          <dd>{dateLabel(entry.lease?.expiresAt ?? null)}</dd>
        </div>
        <div>
          <dt>实际放置</dt>
          <dd>
            {[entry.provider, entry.architecture, entry.guestOs]
              .filter(Boolean)
              .join(" · ") || "等待放置"}
          </dd>
        </div>
        {entry.nodeId ? (
          <div>
            <dt>节点</dt>
            <dd>
              <code>{entry.nodeId}</code>
            </dd>
          </div>
        ) : null}
        {entry.runtimeId ? (
          <div>
            <dt>Runtime</dt>
            <dd>
              <code>{entry.runtimeId}</code>
            </dd>
          </div>
        ) : null}
        {entry.poolId ? (
          <div>
            <dt>容量池</dt>
            <dd>
              <code>{entry.poolId}</code>
            </dd>
          </div>
        ) : null}
        {entry.parentEnvironmentId ? (
          <div>
            <dt>父环境</dt>
            <dd>
              <a
                className="workbench-link"
                href={workspaceHref("environments", entry.parentEnvironmentId, {
                  scope: "managed",
                })}
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                查看父环境
              </a>
            </dd>
          </div>
        ) : null}
        {entry.resources ? (
          <div>
            <dt>申请额度</dt>
            <dd>{capacity(entry.resources.request)}</dd>
          </div>
        ) : null}
        {entry.networkMode ? (
          <div>
            <dt>网络模式</dt>
            <dd>{entry.networkMode}</dd>
          </div>
        ) : null}
        <div>
          <dt>最近更新</dt>
          <dd>{dateLabel(entry.updatedAt)}</dd>
        </div>
      </dl>
      {entry.kind === "infrastructure" &&
      entry.provider === "hyperv" &&
      allowTopology ? (
        <PlatformCapacity
          client={client}
          allocationId={entry.id}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
      <section className="workbench-section">
        <h3>存储</h3>
        <EnvironmentStorage entry={entry} />
      </section>
      {entry.ticketConsumerId === principal.consumerId &&
        principal.role !== "viewer" &&
        principal.scopes.includes("tickets:write") && (
          <WindowsConsole client={client} entry={entry} />
        )}
      {entry.provider === "docker" &&
      !returned &&
      entry.ticketId &&
      entry.ticketConsumerId === principal.consumerId &&
      principal.role !== "viewer" &&
      principal.scopes.includes("tickets:write") ? (
        <>
          <LeaseRemoteSessions
            client={client.remote}
            ticketId={entry.ticketId}
            navigate={navigate}
            connected
          />
        </>
      ) : null}
      {allowTopology && entry.ticketId ? (
        <LeasePerformance
          key={entry.ticketId}
          client={client}
          ticketId={entry.ticketId}
          readOnly
        />
      ) : null}
      {entry.latestOperation ? (
        <section className="workbench-section">
          <h3>最近操作</h3>
          <p>
            {entry.latestOperation.kind} · {entry.latestOperation.state} ·{" "}
            {dateLabel(entry.latestOperation.updatedAt)}
          </p>
          <code>{entry.latestOperation.id}</code>
        </section>
      ) : null}
    </article>
  );
}

function WindowsConsole({
  client,
  entry,
}: {
  client: HitchletClient;
  entry: EnvironmentView;
}) {
  if (
    entry.provider !== "hyperv" ||
    entry.guestOs !== "windows" ||
    entry.ticketPhase !== "ready" ||
    !["running", "unknown"].includes(entry.observedState) ||
    entry.lease?.state !== "active" ||
    !entry.lease.claimedAt ||
    !entry.ticketId
  )
    return null;
  return (
    <WindowsConsolePanel
      key={entry.ticketId + ":" + entry.generation}
      client={client}
      ticketId={entry.ticketId}
      generation={entry.generation}
    />
  );
}

function WindowsConsolePanel({
  client,
  ticketId,
  generation,
}: {
  client: HitchletClient;
  ticketId: string;
  generation: number;
}) {
  const [view, setView] =
    React.useState<
      Awaited<
        ReturnType<
          HitchletClient["ticketCapabilities"]["getConsoleCredentials"]
        >
      >
    >();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(false);
  const [image, setImage] = React.useState<string>();
  const key = React.useRef<string | undefined>(undefined);
  async function capture() {
    setBusy(true);
    setError(false);
    try {
      const result = await client.ticketCapabilities.console(ticketId, {
        generation,
        commandId: crypto.randomUUID(),
        action: { kind: "frame", width: 640, height: 480 },
      });
      setImage(result.frame?.dataBase64);
    } catch {
      setImage(undefined);
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  async function read(prepare: boolean) {
    setBusy(true);
    setError(false);
    try {
      if (prepare) {
        key.current ??= crypto.randomUUID();
        setView(
          await client.ticketCapabilities.prepareConsoleCredentials(
            ticketId,
            generation,
            { idempotencyKey: key.current },
          ),
        );
      } else {
        setView(
          await client.ticketCapabilities.getConsoleCredentials(
            ticketId,
            generation,
          ),
        );
      }
    } catch {
      setView(undefined);
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="workbench-section" aria-label="Windows 控制台">
      <h3>Windows 控制台</h3>
      <p>首次登录可能需要完成 Windows 设置。</p>
      <button disabled={busy} onClick={() => void capture()}>
        {image ? "刷新控制台画面" : "查看控制台画面"}
      </button>
      {image && (
        <img
          alt="Windows 控制台当前画面"
          src={"data:image/png;base64," + image}
        />
      )}
      {view?.authentication ? (
        <>
          <p>账号 {view.authentication.username}</p>
          <input
            aria-label="临时密码"
            type="text"
            autoComplete="off"
            readOnly
            value={view.authentication.password}
          />
          <button onClick={() => setView(undefined)}>隐藏凭据</button>
        </>
      ) : view?.canPrepare ? (
        <button disabled={busy} onClick={() => void read(true)}>
          签发本租约的桌面凭据
        </button>
      ) : view?.status === "not_prepared" ? (
        <p>当前租约未提供桌面凭据。</p>
      ) : (
        <button disabled={busy} onClick={() => void read(false)}>
          {view ? "重新检查登录凭据" : "查看桌面凭据"}
        </button>
      )}
      {error ? <p role="alert">无法读取当前租约的控制台信息。</p> : null}
    </section>
  );
}

/** Keeps graph selection available on refresh and through browser history. */
function resourceHref(key: string | null): string {
  return workspaceHref("environments", null, {
    view: "topology",
    resource: key,
  });
}

/** Finds the parent path of an entry, including the installation root. */
function resourceAncestors(
  key: string | null,
  items: ReadonlyMap<string, TopologyEntry>,
): ReadonlySet<string> {
  const ancestors = new Set<string>();
  let parent = key ? items.get(key)?.parentKey : null;
  while (parent && !ancestors.has(parent)) {
    ancestors.add(parent);
    parent = items.get(parent)?.parentKey;
  }
  return ancestors;
}

/** Returns the visible branches as a tree, walking only the paths that are open. */
function visibleResources(
  children: ReadonlyMap<string, readonly TopologyEntry[]>,
  expanded: ReadonlySet<string>,
): readonly TopologyEntry[] {
  const visited = new Set<string>();
  const visible: TopologyEntry[] = [];
  function visit(item: TopologyEntry): void {
    if (visited.has(item.key)) return;
    visited.add(item.key);
    visible.push(item);
    if (expanded.has(item.key)) {
      for (const child of children.get(item.key) ?? []) visit(child);
    }
  }
  visit(installationRoot);
  return visible;
}

/** Shows the installation's connection and inventory counts in one place. */
function InstallationOverview({
  client,
  connection,
  registeredDevices,
  refreshTopology,
  onUnauthorized,
}: {
  readonly client: HitchletClient;
  readonly connection: HitchletConnection;
  readonly registeredDevices: number | undefined;
  readonly refreshTopology: () => Promise<void>;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}) {
  const load = React.useCallback(
    () =>
      client.admin.management
        .overview()
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, onUnauthorized],
  );
  const overview = useManagementRead(load);
  const inventory = overview.data?.initialization;
  const deviceCount = inventory?.machines ?? registeredDevices;
  return (
    <section aria-label="资源概况">
      <div className="workbench-toolbar">
        <h3>资源概况</h3>
        <button
          type="button"
          className="quiet-button"
          onClick={() =>
            void Promise.all([overview.refresh(), refreshTopology()])
          }
        >
          刷新状态
        </button>
      </div>
      <dl className="workbench-facts">
        <div>
          <dt>连接</dt>
          <dd>
            {
              {
                connecting: "连接中",
                connected: "已连接",
                unavailable: "暂不可达",
              }[connection]
            }
          </dd>
        </div>
        {deviceCount !== undefined ? (
          <div>
            <dt>已登记设备</dt>
            <dd>{deviceCount} 台</dd>
          </div>
        ) : null}
        {inventory ? (
          <>
            <div>
              <dt>运行节点</dt>
              <dd>{inventory.nodes}</dd>
            </div>
            <div>
              <dt>后端连接</dt>
              <dd>{inventory.connections}</dd>
            </div>
            <div>
              <dt>已发布镜像版本</dt>
              <dd>{inventory.publishedVersions}</dd>
            </div>
          </>
        ) : null}
      </dl>
      {overview.error ? (
        <p className="error-inline" role="alert">
          {overview.data ? "实时更新断开，当前显示上次读取的数据。" : null}
          {overview.error}
        </p>
      ) : null}
    </section>
  );
}

/** Display authoritative host and child claims and keep maintenance in the environment page. */
export function TopologyWorkspace({
  visible: isVisible = true,
  client,
  route,
  navigate,
  connection,
  canWrite,
  consumerId,
  refreshRevision,
  nodeActions,
  rootActions,
  onUnauthorized,
}: {
  visible?: boolean;
  client: HitchletClient;
  route: WorkspaceRoute;
  navigate: Navigate;
  connection: HitchletConnection;
  canWrite: boolean;
  consumerId?: string | undefined;
  refreshRevision: number;
  onUnauthorized: (error: ComputeClientError) => void;
  rootActions?: (connected: boolean) => React.ReactNode;
  nodeActions?: NodeActions;
}) {
  const load = React.useCallback(
    () =>
      client.admin
        .machines()
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, onUnauthorized],
  );
  const loadCloud = React.useCallback(
    () =>
      client.admin.inventory
        .cloudAccounts()
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, onUnauthorized],
  );
  const loadRetirements = React.useCallback(
    () =>
      canWrite
        ? client.admin.inventory
            .hostRetirements()
            .catch((error: unknown) =>
              rethrowUnauthorized(error, onUnauthorized),
            )
        : Promise.resolve([]),
    [client, canWrite, onUnauthorized],
  );
  const retirements = useManagementRead(loadRetirements);
  const snapshot = useManagementRead(load);
  const cloud = useManagementRead(loadCloud);
  React.useEffect(() => {
    if (refreshRevision > 0) void snapshot.refresh();
  }, [refreshRevision, snapshot.refresh]);
  const machines = snapshot.data ?? noMachines;
  const accounts = cloud.data?.accounts ?? noCloudAccounts;
  const { entries: items, returnedKeys } = React.useMemo(
    () => resourceTopology(machines, cloud.data, retirements.data ?? undefined),
    [machines, cloud.data, retirements.data],
  );
  const itemsByKey = React.useMemo(
    () => new Map(items.map((item) => [item.key, item])),
    [items],
  );
  const children = React.useMemo(() => {
    const grouped = new Map<string, TopologyEntry[]>();
    for (const item of items) {
      if (!item.parentKey) continue;
      const siblings = grouped.get(item.parentKey) ?? [];
      siblings.push(item);
      grouped.set(item.parentKey, siblings);
    }
    return grouped;
  }, [items]);
  const branches = React.useMemo(() => new Set(children.keys()), [children]);

  const oldNode = route.nodeId
    ? (itemsByKey.get(`node:${route.nodeId}`) ??
      itemsByKey.get(`machine:${route.nodeId}`))
    : undefined;
  const oldAllocation = route.allocationId
    ? itemsByKey.get(`allocation:${route.allocationId}`)
    : undefined;
  const oldSelection =
    oldAllocation?.parentKey === oldNode?.key
      ? (oldAllocation ?? oldNode)
      : oldNode;
  const resourceKey = route.resourceKey;
  const requestedKey = resourceKey?.startsWith("pool:")
    ? machines
        .flatMap((entry) => entry.dependencyTree)
        .find((item) => item.key === resourceKey && item.kind === "pool")
        ?.parentKey
    : resourceKey;
  const selectedKey =
    requestedKey ??
    oldSelection?.key ??
    (route.view === "maintenance" || route.view === "artifact-sources"
      ? hitchletRootKey
      : null);
  const selection = selectedKey ? itemsByKey.get(selectedKey) : undefined;
  const retirement =
    selection?.kind === "machine" || selection?.kind === "retired-host"
      ? retirements.data?.find((host) => host.machineId === selection.id)
      : undefined;
  const refreshRetirements = React.useCallback(async () => {
    await Promise.all([retirements.refresh(), snapshot.refresh()]);
  }, [retirements.refresh, snapshot.refresh]);
  const returnedRequest = returnedKeys.has(
    resourceKey ??
      (route.allocationId
        ? `allocation:${route.allocationId}`
        : route.nodeId
          ? `node:${route.nodeId}`
          : ""),
  );
  const account =
    selection?.kind === "cloud-account"
      ? accounts.find((entry) => entry.id === selection.id)
      : undefined;
  const machine =
    selection && "claimed" in selection
      ? machines.find((entry) =>
          entry.dependencyTree.some((item) => item.key === selection?.key),
        )
      : undefined;
  const installationTab =
    route.view === "maintenance" || route.view === "artifact-sources"
      ? "config"
      : "info";
  const connected = connection === "connected";
  const connectionReady = connected && !snapshot.error;
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(
    () => new Set([hitchletRootKey]),
  );
  const ancestors = React.useMemo(
    () => resourceAncestors(selectedKey, itemsByKey),
    [selectedKey, itemsByKey],
  );
  React.useEffect(() => {
    setExpanded((current) =>
      [...ancestors].every((key) => current.has(key))
        ? current
        : new Set([...current, ...ancestors]),
    );
  }, [ancestors]);
  const visible = React.useMemo(
    () => visibleResources(children, expanded),
    [children, expanded],
  );

  function toggle(key: string): void {
    if (expanded.has(key) && ancestors.has(key)) navigate(resourceHref(key));
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
    <div
      className="resource-workspace"
      data-inspector-open={!!selection}
      hidden={!isVisible}
    >
      <section className="resource-canvas" aria-label="资源拓扑">
        <ResourceTopologyCanvas
          items={visible}
          connection={snapshot.error ? "unavailable" : connection}
          selected={selection?.key ?? null}
          hrefFor={(item) =>
            item.kind === "retired-hosts" ? null : resourceHref(item.key)
          }
          navigate={navigate}
          branches={branches}
          expanded={expanded}
          onToggle={toggle}
        />
        <div className="resource-canvas-toolbar">
          <details className="resource-canvas-menu">
            <summary>
              <span aria-hidden="true">◇</span>
              <h1>资源环境</h1>
            </summary>
            <div className="resource-canvas-menu-items">
              <button
                type="button"
                onClick={(event) => {
                  event.currentTarget
                    .closest("details")
                    ?.removeAttribute("open");
                  void snapshot.refresh();
                  void cloud.refresh();
                }}
              >
                刷新拓扑
              </button>
              <a
                href="/environments?view=list&scope=managed"
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                环境列表
              </a>
              <a
                href="/environments"
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                我的环境
              </a>
              <a
                href="/environments?view=acquire"
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                申请环境
              </a>
            </div>
          </details>
          {snapshot.error ? (
            <Observation at={snapshot.at} error={snapshot.error} />
          ) : null}
          {!snapshot.data && !snapshot.error ? (
            <span role="status">正在读取…</span>
          ) : null}
          {cloud.error ? (
            <span role="status">暂时无法读取公有云账号。</span>
          ) : null}
          {returnedRequest ? (
            <span role="status">
              该资源已归还。{" "}
              <a
                className="workbench-link"
                href={workspaceHref("tickets", null, {
                  scope: "managed",
                  phase: "released",
                  nodeId: oldNode?.kind === "node" ? oldNode.id : null,
                })}
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                查看已归还的 Ticket
              </a>
            </span>
          ) : snapshot.data &&
            cloud.data &&
            (route.resourceKey || route.nodeId) &&
            !selection ? (
            <span role="status">该资源暂不可读。</span>
          ) : null}
        </div>
      </section>
      {selection?.kind === "installation" ? (
        <ResourceInspector
          title="Hitchlet"
          onClose={() => navigate(resourceHref(null))}
        >
          <InspectorSections
            key={route.view ?? installationTab}
            initial={installationTab}
            sections={[
              {
                id: "info",
                content: (
                  <InstallationOverview
                    client={client}
                    connection={connection}
                    registeredDevices={snapshot.data?.length}
                    refreshTopology={snapshot.refresh}
                    onUnauthorized={onUnauthorized}
                  />
                ),
              },
              {
                id: "config",
                content: (
                  <>
                    <ControllerAddressSettings
                      client={client}
                      disabled={!canWrite || !connected}
                      onUnauthorized={onUnauthorized}
                    />
                    {rootActions?.(connected)}
                  </>
                ),
              },
            ]}
          />
        </ResourceInspector>
      ) : selection?.kind === "public-cloud" || account ? (
        <ResourceInspector
          title={selection?.name ?? "公有云"}
          onClose={() => navigate(resourceHref(null))}
        >
          <InspectorSections
            key={selection?.key}
            sections={[
              {
                id: "info",
                content: (
                  <>
                    {account ? (
                      <dl className="workbench-facts">
                        <div>
                          <dt>云供应商</dt>
                          <dd>{account.provider}</dd>
                        </div>
                      </dl>
                    ) : cloud.data ? (
                      <p>已配置 {accounts.length} 个云账号。</p>
                    ) : (
                      <Observation at={cloud.at} error={cloud.error} />
                    )}
                    {account &&
                    cloud.data?.providers.some(
                      (provider) =>
                        provider.id === account.provider &&
                        provider.resourceKind === "compute",
                    ) &&
                    snapshot.data &&
                    !snapshot.error &&
                    !children.has(`cloud-account:${account.id}`) ? (
                      <p className="muted">暂无关联虚拟机。</p>
                    ) : null}
                  </>
                ),
              },
              {
                id: "config",
                content: (
                  <PublicCloudPanel
                    key={selection?.key}
                    client={client}
                    disabled={!canWrite}
                    onUnauthorized={onUnauthorized}
                    onAccountsChanged={() => void cloud.refresh()}
                    {...(account ? { initialAccount: account } : {})}
                  />
                ),
              },
            ]}
          />
        </ResourceInspector>
      ) : selection?.kind === "private-cloud" ? (
        <ResourceInspector
          title={selection.name}
          onClose={() => navigate(resourceHref(null))}
        >
          <InspectorSections
            key={selection.key}
            initial="info"
            sections={[
              {
                id: "info",
                content: snapshot.data ? (
                  <p>
                    已登记设备{" "}
                    {
                      machines.filter((entry) => entry.source === "local")
                        .length
                    }{" "}
                    台。
                  </p>
                ) : (
                  <Observation at={snapshot.at} error={snapshot.error} />
                ),
              },
              {
                id: "register",
                content: (
                  <HostEnrollmentPanel
                    client={client}
                    disabled={!canWrite || !connected}
                  />
                ),
              },
              {
                id: "peripherals",
                content: (
                  <SmartPlugs
                    inventory={client.admin.inventory}
                    disabled={!canWrite || !connected}
                  />
                ),
              },
            ]}
          />
        </ResourceInspector>
      ) : selection?.kind === "retired-host" && retirement ? (
        <ResourceInspector
          title={selection.name}
          onClose={() => navigate(resourceHref(null))}
        >
          <ArchivedHostCleanup
            key={retirement.machineId}
            host={retirement}
            disabled={!connectionReady}
          />
        </ResourceInspector>
      ) : machine && selection && "claimed" in selection ? (
        <TopologyResourceInspector
          key={selection.key}
          client={client}
          machine={machine}
          selection={selection}
          navigate={navigate}
          canWrite={canWrite}
          consumerId={consumerId}
          connected={connectionReady}
          refreshRevision={refreshRevision}
          refreshTopology={snapshot.refresh}
          retirement={retirement}
          refreshRetirements={refreshRetirements}
          onUnauthorized={onUnauthorized}
          onClose={() => navigate(resourceHref(null))}
          onEngineRegistered={() => {
            setExpanded((current) => new Set([...current, selection.key]));
            void snapshot.refresh();
          }}
          nodeActions={nodeActions}
        />
      ) : null}
    </div>
  );
}
