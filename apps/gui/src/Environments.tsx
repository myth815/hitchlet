import React from "react";
import {
  ComputeClientError,
  type AuthenticatedPrincipal,
  type EnvironmentView,
  type HitchletClient,
} from "@hitchlet/sdk";
import { cleanupLabel, dateLabel, phaseLabel } from "./format.js";
import { MachinePanel } from "./MachinePanel.js";
import {
  ResourceTopologyCanvas,
  type TreeEntry,
} from "./ResourceTopologyCanvas.js";
import { Observation, useManagementRead } from "./ManagementUI.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
  type WorkspaceRoute,
} from "./workspace-route.js";

type Machine = Awaited<ReturnType<HitchletClient["admin"]["machines"]>>[number];
const noMachines: readonly Machine[] = [];

const environmentStates: Readonly<Record<string, string>> = {
  creating: "准备中",
  running: "运行中",
  stopped: "已停止",
  unknown: "待查实",
  absent: "已移除",
  error: "失败",
};
function capacity(value: {
  cpuMillis: number;
  memoryMiB: number;
  scratchMiB: number;
}): string {
  return `${value.cpuMillis / 1000} vCPU · ${value.memoryMiB} MiB 内存 · ${value.scratchMiB} MiB 临时盘`;
}

function environmentStatus(environment: EnvironmentView): string {
  const lifecycle = environment.lifecycle;
  if (lifecycle) {
    if (lifecycle.phase === "released") return "已释放";
    if (lifecycle.returnProgress === "blocked") return "清理受阻";
    if (lifecycle.phase === "reclaiming") return "回收中";
    if (lifecycle.phase === "draining") return "排空中";
    if (lifecycle.availability === "available") return "运行中";
    if (lifecycle.availability === "unknown") return "待查实";
    if (lifecycle.availability === "unavailable") return "当前不可用";
    return "准备中";
  }
  if (environment.cleanupStatus === "complete") return "已释放";
  if (environment.cleanupStatus === "blocked") return "清理受阻";
  if (
    environment.desiredState === "absent" ||
    environment.ticketPhase === "releasing"
  )
    return "回收中";
  if (environment.drainRequested) return "排空中";
  return (
    environmentStates[environment.observedState] ?? environment.observedState
  );
}

/** Displays return progress independently of the environment's technical state. */
function environmentReturnLabel(environment: EnvironmentView): string {
  const progress = environment.lifecycle?.returnProgress;
  if (
    progress === "not_requested" ||
    (progress === undefined &&
      environment.desiredState !== "absent" &&
      environment.ticketPhase !== "releasing" &&
      environment.cleanupStatus !== "complete")
  ) {
    return "尚未开始归还";
  }
  return cleanupLabel(progress ?? environment.cleanupStatus);
}

/** Reports an expired management session before forwarding a read failure. */
function rethrowUnauthorized(
  error: unknown,
  onUnauthorized: (error: ComputeClientError) => void,
): never {
  if (error instanceof ComputeClientError && error.statusCode === 401)
    onUnauthorized(error);
  throw error;
}

const vsCodeMountStates = {
  pending: "等待确认",
  mounted: "已挂载",
  released: "已释放",
} satisfies Record<
  NonNullable<EnvironmentView["vsCodeMount"]>["status"],
  string
>;

const operationStates = {
  planned: "等待执行",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  unknown: "待查实",
  cancelled: "已取消",
} satisfies Record<
  NonNullable<EnvironmentView["latestOperation"]>["state"],
  string
>;

const operationNames: Readonly<Record<string, string>> = {
  "allocation.provision": "准备环境",
  "allocation.cleanup": "回收环境",
};

interface TicketEnvironmentSectionProps {
  readonly client: HitchletClient;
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
      aria-label="环境与工具"
      data-environment-id={entry?.id}
    >
      <div className="workbench-toolbar">
        <h3>环境与工具</h3>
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
                  data-tone={
                    status === "运行中"
                      ? "success"
                      : entry.cleanupStatus === "blocked" ||
                          entry.observedState === "error"
                        ? "danger"
                        : "neutral"
                  }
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
          <EnvironmentToolsAndStorage entry={entry} />
        </>
      ) : null}
    </section>
  );
}

/**
 * Presents confirmed tool mounts and the storage paths recorded for an allocation.
 * @param props - The allocation and whether to display its tool digest.
 * @returns Tool status and recorded storage paths.
 */
function EnvironmentToolsAndStorage({
  entry,
  showDigest = false,
}: {
  readonly entry: EnvironmentView;
  readonly showDigest?: boolean;
}) {
  return (
    <>
      {entry.vsCodeMount ? (
        <p>
          VS Code 工具包 · {vsCodeMountStates[entry.vsCodeMount.status]}
          {showDigest ? (
            <>
              {" "}
              · <code>{entry.vsCodeMount.digest}</code>
            </>
          ) : null}
        </p>
      ) : (
        <p className="muted">没有确认的工具挂载。</p>
      )}
      {entry.storage.length ? (
        <>
          {entry.cleanupStatus === "complete" ? (
            <p className="muted">归还前的存储配置</p>
          ) : null}
          <ul aria-label="存储配置">
            {entry.storage.map((mount) => (
              <li key={mount.mountPath}>
                <code>{mount.mountPath}</code> ·{" "}
                {mount.mode === "read_only" ? "只读" : "读写"}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">没有登记的存储挂载。</p>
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
          data-tone={
            environmentStatus(entry) === "运行中"
              ? "success"
              : entry.cleanupStatus === "blocked"
                ? "danger"
                : "neutral"
          }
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
        {allowTopology && entry.nodeId ? (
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
            {entry.kind === "infrastructure" ? "平台自持" : "Ticket 租用"}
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
        <h3>工具与存储</h3>
        <EnvironmentToolsAndStorage entry={entry} showDigest />
      </section>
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

function PlatformCapacity({
  client,
  allocationId,
  onUnauthorized,
}: {
  client: HitchletClient;
  allocationId: string;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const load = React.useCallback(
    () =>
      client.admin
        .hyperVUbuntu(allocationId)
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, allocationId, onUnauthorized],
  );
  const snapshot = useManagementRead(load);
  const view =
    snapshot.data?.allocationId === allocationId ? snapshot.data : null;
  return (
    <section className="workbench-section">
      <h3>父子池容量</h3>
      {snapshot.error ? (
        <Observation at={snapshot.at} error={snapshot.error} />
      ) : null}
      {view ? (
        <dl className="workbench-facts">
          <div>
            <dt>Windows 根池占用</dt>
            <dd>{capacity(view.rootClaim)}</dd>
          </div>
          {view.docker ? (
            <>
              <div>
                <dt>Docker 子池额度</dt>
                <dd>{capacity(view.docker.total)}</dd>
              </div>
              <div>
                <dt>来宾保留</dt>
                <dd>{capacity(view.docker.reserve)}</dd>
              </div>
              <div>
                <dt>子池使用</dt>
                <dd>{capacity(view.docker.inUse)}</dd>
              </div>
            </>
          ) : (
            <div>
              <dt>Docker 子池</dt>
              <dd>尚未接入</dd>
            </div>
          )}
        </dl>
      ) : null}
    </section>
  );
}

/** Resolve a graph resource to the existing environment view or topology selection. */
function topologyHref(item: TreeEntry): string | null {
  if (
    item.kind === "allocation" &&
    (item.purpose === "tenant" || item.purpose === "infrastructure")
  )
    return workspaceHref("environments", item.id, {
      scope: "managed",
      show: "all",
    });
  if (item.kind === "node" || item.kind === "machine")
    return workspaceHref("environments", null, {
      view: "topology",
      nodeId: item.id,
    });
  return null;
}

/**
 * Locates the exact allocation represented by the topology link, including after release.
 * @param props - The selected allocation and node, navigation and read callbacks.
 * @returns The allocation's authorized environment and Ticket links.
 */
function TopologyAllocationDetail({
  client,
  allocationId,
  nodeId,
  navigate,
  refreshRevision,
  onUnauthorized,
}: {
  readonly client: HitchletClient;
  readonly allocationId: string;
  readonly nodeId: string;
  readonly navigate: Navigate;
  readonly refreshRevision: number;
  readonly onUnauthorized: (error: ComputeClientError) => void;
}) {
  const load = React.useCallback(
    () =>
      client.environments
        .get(allocationId)
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, allocationId, onUnauthorized],
  );
  const snapshot = useManagementRead(load);
  React.useEffect(() => {
    if (refreshRevision > 0) void snapshot.refresh();
  }, [refreshRevision, snapshot.refresh]);
  const entry =
    snapshot.data?.id === allocationId && snapshot.data.nodeId === nodeId
      ? snapshot.data
      : null;
  return (
    <section className="workbench-section" aria-label="对应分配">
      <h3>对应分配</h3>
      {snapshot.error ? (
        <Observation at={snapshot.at} error={snapshot.error} />
      ) : null}
      {entry ? (
        <>
          <p>
            {entry.name} · {environmentStatus(entry)}
          </p>
          <div className="workbench-actions">
            <a
              className="workbench-link"
              href={workspaceHref("environments", entry.id, {
                scope: "managed",
                show: "all",
              })}
              onClick={(event) => followWorkspaceLink(event, navigate)}
            >
              查看对应环境
            </a>
            {entry.ticketId ? (
              <a
                className="workbench-link"
                href={workspaceHref("tickets", entry.ticketId, {
                  scope: "managed",
                })}
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                查看对应 Ticket
              </a>
            ) : null}
          </div>
        </>
      ) : snapshot.error ? null : snapshot.data ? (
        <p role="status">无法确认所选节点与该分配的关联。</p>
      ) : (
        <p role="status">正在读取对应分配…</p>
      )}
    </section>
  );
}

/** Display authoritative host and child claims and keep maintenance in the environment page. */
export function TopologyWorkspace({
  client,
  route,
  navigate,
  connected,
  canWrite,
  refreshRevision,
  nodeActions,
  onUnauthorized,
}: {
  client: HitchletClient;
  route: WorkspaceRoute;
  navigate: Navigate;
  connected: boolean;
  canWrite: boolean;
  refreshRevision: number;
  onUnauthorized: (error: ComputeClientError) => void;
  nodeActions?: (
    nodeId: string,
    onTopologyRefresh: () => Promise<void>,
    connected: boolean,
  ) => React.ReactNode;
}) {
  const load = React.useCallback(
    () =>
      client.admin
        .machines()
        .catch((error: unknown) => rethrowUnauthorized(error, onUnauthorized)),
    [client, onUnauthorized],
  );
  const snapshot = useManagementRead(load);
  React.useEffect(() => {
    if (refreshRevision > 0) void snapshot.refresh();
  }, [refreshRevision, snapshot.refresh]);
  const machines = snapshot.data ?? noMachines;
  const items = React.useMemo(
    () => machines.flatMap((item) => item.dependencyTree),
    [machines],
  );
  const machine = route.nodeId
    ? machines.find(
        (item) =>
          item.machineId === route.nodeId ||
          item.nodes.some((node) => node.id === route.nodeId),
      )
    : machines[0];
  const node = machine?.nodes.find((item) => item.id === route.nodeId);
  const allocationKey = route.allocationId
    ? `allocation:${route.allocationId}`
    : null;
  const selected =
    allocationKey &&
    node &&
    machine?.dependencyTree.some(
      (item) =>
        item.key === allocationKey && item.parentKey === `node:${node.id}`,
    )
      ? allocationKey
      : node
        ? `node:${node.id}`
        : machine
          ? `machine:${machine.machineId}`
          : null;
  return (
    <div className="workbench-grid">
      <section className="workbench-list" aria-label="资源拓扑">
        <div className="workbench-toolbar">
          <h2>资源拓扑</h2>
          <button
            className="quiet-button"
            onClick={() => void snapshot.refresh()}
          >
            刷新拓扑
          </button>
        </div>
        <Observation at={snapshot.at} error={snapshot.error} />
        {!snapshot.data && !snapshot.error ? (
          <p role="status">正在读取资源拓扑…</p>
        ) : null}
        {snapshot.data && !machines.length ? (
          <p className="workbench-empty">没有已登记的机器。</p>
        ) : null}
        {machines.length ? (
          <ResourceTopologyCanvas
            items={items}
            selected={selected}
            hrefFor={topologyHref}
            navigate={navigate}
          />
        ) : null}
      </section>
      {machine ? (
        <article className="workbench-detail" aria-label="节点与容量">
          <h2>{node?.name ?? machine.name}</h2>
          <dl className="workbench-facts">
            <div>
              <dt>机器</dt>
              <dd>
                {machine.name} ·{" "}
                {machine.usageMode === "shared" ? "人机共用" : "专用"}
              </dd>
            </div>
            <div>
              <dt>人员</dt>
              <dd>
                {
                  { present: "有人使用", absent: "无人", unknown: "未知" }[
                    machine.hostObservation.humanPresence
                  ]
                }{" "}
                · {machine.hostObservation.state} ·{" "}
                {machine.hostObservation.receivedAtMs === null
                  ? "未观测"
                  : new Date(
                      machine.hostObservation.receivedAtMs,
                    ).toLocaleString("zh-CN")}
              </dd>
            </div>
            <div>
              <dt>物理根池占用</dt>
              <dd>{capacity(machine.physicalUsage)}</dd>
            </div>
            <div>
              <dt>工作负载占用</dt>
              <dd>{capacity(machine.workloadUsage)}</dd>
            </div>
            {node ? (
              <>
                <div>
                  <dt>节点状态</dt>
                  <dd>
                    {node.observedHealth} ·{" "}
                    {node.canAdmit ? "可接单" : "暂停接单"}
                  </dd>
                </div>
                <div>
                  <dt>可用额度</dt>
                  <dd>{capacity(node.available)}</dd>
                </div>
              </>
            ) : null}
          </dl>
          {node && route.allocationId ? (
            <TopologyAllocationDetail
              client={client}
              allocationId={route.allocationId}
              nodeId={node.id}
              navigate={navigate}
              refreshRevision={refreshRevision}
              onUnauthorized={onUnauthorized}
            />
          ) : null}
          {node?.parentAllocationId ? (
            <>
              <a
                className="workbench-link"
                href={workspaceHref("environments", node.parentAllocationId, {
                  scope: "managed",
                })}
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                查看父环境
              </a>
              <PlatformCapacity
                client={client}
                allocationId={node.parentAllocationId}
                onUnauthorized={onUnauthorized}
              />
            </>
          ) : null}
          {node
            ? nodeActions?.(
                node.id,
                snapshot.refresh,
                connected && !snapshot.error,
              )
            : null}
          <details className="workbench-section">
            <summary>机器策略、维护与电源</summary>
            <MachinePanel
              key={machine.machineId}
              client={client}
              machines={[machine]}
              onRefresh={snapshot.refresh}
              canWrite={canWrite}
              connected={connected && !snapshot.error}
              showDependencyTree={false}
            />
          </details>
        </article>
      ) : (
        <div className="workbench-detail workbench-empty">
          {route.nodeId ? "该节点暂不可读。" : "选择资源拓扑中的机器或节点。"}
        </div>
      )}
    </div>
  );
}
