import { RemoteWorkspace } from "./RemoteWorkspace.js";
import React from "react";
import {
  useWorkspaceNavigation,
  useWorkspaceView,
} from "./workspace-navigation.js";
import { makeClient, errorText, useBrowserSession } from "./browser-session.js";
import type { HitchletClient } from "@hitchlet/sdk";
import { LoginPanel, RecoveryPanel } from "./Panels.js";
import { AuthorizedAcquire } from "./AuthorizedAcquire.js";
import { ConsumerEnvironmentAcquire } from "./ConsumerEnvironmentAcquire.js";
import { StorageWorkspace } from "./StorageWorkspace.js";
import { StorageOverview } from "./StorageOverview.js";
import { TicketWorkspace, useTicketWorkspace } from "./ticket-workspace.js";
import { ManagementConsole } from "./ManagementConsole.js";
import { EventUpdates } from "./EventUpdates.js";
import { ConsoleShell } from "./ConsoleShell.js";
import { ArtifactSourcesWorkspace } from "./ArtifactSourcesWorkspace.js";
import { EnvironmentWorkspace, TopologyWorkspace } from "./Environments.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
} from "./workspace-route.js";

type Health = Awaited<ReturnType<HitchletClient["health"]>>;

export function App({
  client: injected,
  replaceSignIn,
}: {
  client?: HitchletClient;
  replaceSignIn?: Navigate;
}) {
  const [client] = React.useState(() => injected ?? makeClient());
  const navigation = useWorkspaceNavigation();
  const {
    route,
    navigate,
    replaceRoute,
    finishNewRemoteShortcut,
    setLastTopologyRoute,
  } = navigation;
  const [refreshRevision, setRefreshRevision] = React.useState(0);
  const [health, setHealth] = React.useState<Health | null>(null);
  const [healthError, setHealthError] = React.useState("");
  const resetTickets = React.useRef<(() => void) | null>(null);
  const resetWorkspace = React.useCallback(() => {
    resetTickets.current?.();
    setLastTopologyRoute(null);
  }, [setLastTopologyRoute]);
  const {
    principal,
    principalRef,
    sessionEpoch,
    sessionReady,
    signingIn,
    loginHref,
    logoutStatus,
    logout,
    error,
    setError,
    notice,
    setNotice,
    captureError,
  } = useBrowserSession(client, replaceRoute, resetWorkspace, replaceSignIn);
  const {
    canManage,
    fullAdmin,
    canReadManagedTickets,
    managedTickets,
    tenantOnly,
    environmentHome,
    activePage,
    view,
    remoteReturn,
    topologyRoute,
    acquireHref,
  } = useWorkspaceView(principal, navigation);
  const renderEpoch = sessionEpoch.current;
  const safeError = React.useCallback(
    (e: unknown) => {
      if (
        renderEpoch === sessionEpoch.current &&
        principalRef.current?.consumerId === principal?.consumerId
      )
        captureError(e);
    },
    [captureError, principal, renderEpoch],
  );

  React.useEffect(() => {
    let alive = true;
    const load = () =>
      void client
        .health()
        .then((value) => {
          if (alive) {
            setHealth(value);
            setHealthError("");
          }
        })
        .catch((e: unknown) => {
          if (alive) setHealthError(errorText(e));
        });
    load();
    const timer = window.setInterval(load, 15_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [client]);

  const workspace = useTicketWorkspace({
    client,
    principal,
    route,
    view,
    navigate,
    replaceRoute,
    acquireHref,
    sessionEpoch,
    principalRef,
    health,
    healthError,
    tenantOnly,
    refreshRevision,
    safeError,
    captureError,
    setNotice,
    setError,
    onRefreshRevision: () => setRefreshRevision((value) => value + 1),
  });
  React.useLayoutEffect(() => {
    resetTickets.current = workspace.resetWorkspace;
    return () => {
      resetTickets.current = null;
    };
  }, [workspace.resetWorkspace]);

  const remoteWorkbench =
    view === "remote" && !!principal && sessionReady && logoutStatus === "idle";
  const managedStorage = view === "storage" && route.managed && fullAdmin;
  const acquireProps = {
    linkedId: view === "acquire" ? route.networkId : null,
    hasTicketWrite: workspace.hasTicketWrite,
    canOperate: workspace.canOperate,
    busy: !!workspace.busy,
    blocked: workspace.pendingFor("acquire"),
    onAcquire: (request: import("@hitchlet/sdk").AcquireRequest) =>
      void workspace.acquire(request),
    client,
  };
  const acquireKey = JSON.stringify([
    principal?.consumerId,
    route.nodeId,
    route.requestedKind,
    route.networkId,
    route.checkoutId,
    route.composeStorage,
  ]);
  const viewTitle =
    view === "remote"
      ? "远程"
      : view === "storage"
        ? managedStorage
          ? "存储观测"
          : "我的存储"
        : view === "acquire"
          ? "申请环境"
          : tenantOnly
            ? "我的 Ticket"
            : activePage === "tickets"
              ? "Ticket"
              : "环境工作台";
  return (
    <ConsoleShell
      active={activePage}
      showSources={fullAdmin}
      {...(!tenantOnly
        ? { environmentHref: remoteReturn?.href ?? environmentHome }
        : {})}
      onNavigate={navigate}
      showNavigation={!!principal}
      {...(principal
        ? {
            account: `${principal.role} · ${principal.consumerId.slice(0, 8)}`,
            onLogout: () => void logout(),
          }
        : {})}
    >
      <main
        className={
          !principal
            ? "workbench workbench-signin"
            : remoteWorkbench
              ? "workbench-remote-page"
              : view === "topology"
                ? "workbench workbench-resource-page"
                : view === "sources"
                  ? "workbench workbench-artifact-page"
                  : "workbench"
        }
      >
        {principal &&
        !remoteWorkbench &&
        view !== "topology" &&
        view !== "sources" ? (
          <header className="workbench-header">
            <h1 className="workbench-title">{viewTitle}</h1>
            {principal && activePage === "environments" ? (
              <nav className="workbench-subnav" aria-label="环境视图">
                <a
                  href="/environments"
                  aria-current={
                    view === "environments" && !route.managed
                      ? "page"
                      : undefined
                  }
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  我的环境
                </a>
                {fullAdmin ? (
                  <>
                    <a
                      href="/environments?scope=managed"
                      aria-current={
                        view === "environments" && route.managed
                          ? "page"
                          : undefined
                      }
                      onClick={(event) => followWorkspaceLink(event, navigate)}
                    >
                      纳管环境
                    </a>
                    <a
                      href="/environments?view=topology"
                      onClick={(event) => followWorkspaceLink(event, navigate)}
                    >
                      资源拓扑
                    </a>
                  </>
                ) : null}
                {canManage ? (
                  <a
                    href="/environments?view=maintenance"
                    aria-current={view === "management" ? "page" : undefined}
                    onClick={(event) => followWorkspaceLink(event, navigate)}
                  >
                    管理工作台
                  </a>
                ) : null}
                <a
                  href={acquireHref}
                  aria-current={view === "acquire" ? "page" : undefined}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  申请环境
                </a>
              </nav>
            ) : null}
            {principal && activePage === "tickets" && canReadManagedTickets ? (
              <nav className="workbench-subnav" aria-label="Ticket 范围">
                <a
                  href="/tickets"
                  aria-current={!managedTickets ? "page" : undefined}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  我的 Ticket
                </a>
                <a
                  href="/tickets?scope=managed"
                  aria-current={managedTickets ? "page" : undefined}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  授权范围
                </a>
              </nav>
            ) : null}
            {activePage === "storage" && fullAdmin ? (
              <nav className="workbench-subnav" aria-label="存储范围">
                <a
                  href="/storage"
                  aria-current={!managedStorage ? "page" : undefined}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  我的存储
                </a>
                <a
                  href="/storage?scope=managed"
                  aria-current={managedStorage ? "page" : undefined}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  存储观测
                </a>
              </nav>
            ) : null}
            {principal &&
            activePage === "tickets" &&
            view !== "acquire" &&
            view !== "landing" ? (
              <a
                className="workbench-link"
                href={acquireHref}
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                申请环境
              </a>
            ) : null}
          </header>
        ) : null}
        {principal?.scopes.includes("events:read") ? (
          <div
            className={view === "topology" ? "resource-live-events" : undefined}
            hidden={view === "sources" || remoteWorkbench}
          >
            <EventUpdates
              key={`events:${principal.consumerId}`}
              client={client}
              showStatus={view !== "sources" && !remoteWorkbench}
              onRefresh={workspace.refreshWorkspace}
              onUnauthorized={safeError}
            />
          </div>
        ) : null}
        {principal && (view === "management" || view === "managed-tickets") ? (
          <ManagementConsole
            key={`management:${principal.consumerId}:${view}`}
            connected={!!health && !healthError}
            client={client}
            principal={principal}
            onUnauthorized={safeError}
            {...(view === "managed-tickets"
              ? {
                  ticketWorkspace: {
                    route,
                    navigate,
                    onEnvironment: (id: string) =>
                      navigate(
                        workspaceHref("environments", id, {
                          scope: "managed",
                          show: "all",
                        }),
                      ),
                  },
                }
              : {})}
          />
        ) : null}
        {principal && !remoteWorkbench && notice ? (
          <div className="notice" role="status">
            {notice}
          </div>
        ) : null}
        {principal &&
        !remoteWorkbench &&
        error &&
        error !== healthError &&
        error !== workspace.listError ? (
          <div className="error-banner" role="alert">
            {error}
          </div>
        ) : null}
        {logoutStatus !== "idle" ? (
          <section className="login-card" aria-label="退出会话">
            {logoutStatus === "pending" ? (
              <p role="status">正在退出会话…</p>
            ) : (
              <>
                <p role="alert">无法确认已退出，请检查连接后重试。</p>
                <button type="button" onClick={() => void logout()}>
                  重试退出
                </button>
              </>
            )}
          </section>
        ) : !sessionReady || !principal ? (
          <LoginPanel
            loading={!sessionReady || signingIn}
            href={loginHref}
            error={error}
            notice={notice}
          />
        ) : (
          <>
            {!remoteWorkbench ? (
              <RecoveryPanel
                commands={workspace.commands}
                busy={!!workspace.busy}
                onResume={(command) => void workspace.resumeCommand(command)}
              />
            ) : null}
            {view === "sources" ? (
              <ArtifactSourcesWorkspace
                client={client.artifactSources}
                onUnauthorized={safeError}
              />
            ) : null}
            {view === "environments" ? (
              <EnvironmentWorkspace
                key={`${principal.consumerId}:${route.managed}`}
                client={client}
                principal={principal}
                route={route}
                navigate={navigate}
                allowTopology={fullAdmin}
                refreshRevision={refreshRevision}
                onUnauthorized={safeError}
              />
            ) : null}
            <RemoteWorkspace
              key={`remote:${principal.consumerId}:${renderEpoch}`}
              client={client.remote}
              visible={view === "remote"}
              initialTarget={route.remoteTarget}
              initialProtocol={route.remoteProtocol}
              initialDesktop={route.remoteDesktop}
              autoConnect={route.remoteAutoConnect}
              onNewShortcutConsumed={finishNewRemoteShortcut}
            >
              {topologyRoute ? (
                <TopologyWorkspace
                  visible={view === "topology"}
                  key={principal.consumerId}
                  consumerId={principal.consumerId}
                  client={client}
                  route={topologyRoute}
                  navigate={navigate}
                  connection={
                    healthError
                      ? "unavailable"
                      : health
                        ? "connected"
                        : "connecting"
                  }
                  canWrite={fullAdmin && !!health && !healthError}
                  refreshRevision={refreshRevision}
                  onUnauthorized={safeError}
                  rootActions={(topologyConnected) => (
                    <ManagementConsole
                      resourceInspector
                      initialArtifactSource={
                        topologyRoute.view === "artifact-sources"
                      }
                      client={client}
                      principal={principal}
                      connected={topologyConnected}
                      onUnauthorized={safeError}
                    />
                  )}
                  nodeActions={(
                    nodeId,
                    onTopologyRefresh,
                    topologyConnected,
                    context,
                  ) => (
                    <ManagementConsole
                      key={nodeId}
                      client={client}
                      principal={principal}
                      connected={topologyConnected}
                      nodeOperationsFor={{ id: nodeId, ...context }}
                      onNodeAdmissionChanged={onTopologyRefresh}
                      onUnauthorized={safeError}
                    />
                  )}
                />
              ) : null}
            </RemoteWorkspace>
            {view === "tickets" ? (
              <TicketWorkspace workspace={workspace} />
            ) : null}
            {view === "storage" ? (
              managedStorage ? (
                <StorageOverview
                  key={principal.consumerId}
                  client={client.admin}
                  onUnauthorized={safeError}
                />
              ) : (
                <StorageWorkspace
                  key={principal.consumerId}
                  client={client.storage}
                  consumerId={principal.consumerId}
                  canApply={workspace.hasTicketWrite}
                  canWrite={principal.role !== "viewer"}
                  route={route}
                  navigate={navigate}
                  acquireHref={acquireHref}
                  revision={refreshRevision}
                  onUnauthorized={safeError}
                />
              )
            ) : null}
            <div hidden={view !== "acquire"}>
              {view === "acquire" &&
              !route.checkoutId &&
              route.nodeId &&
              route.requestedKind ? (
                <AuthorizedAcquire
                  {...acquireProps}
                  key={acquireKey}
                  target={{ nodeId: route.nodeId, kind: route.requestedKind }}
                />
              ) : (
                <ConsumerEnvironmentAcquire
                  {...acquireProps}
                  key={acquireKey}
                  checkoutId={route.checkoutId}
                  composeStorage={route.composeStorage}
                  onUnauthorized={safeError}
                />
              )}
              <section className="catalog-section">
                <div className="section-title-row">
                  <div>
                    <div className="section-kicker">只读授权目录</div>
                    <h2>可用镜像</h2>
                  </div>
                </div>
                {workspace.images.length ? (
                  <div className="catalog-grid">
                    {workspace.images.map((image) => (
                      <article key={image.id}>
                        <span className="image-glyph">▧</span>
                        <b>{image.name}</b>
                        <p>{image.description}</p>
                        <small>{image.id}</small>
                        <small>
                          申请向导提供当前授权的不可变版本、网络和存储选择。
                        </small>
                      </article>
                    ))}
                  </div>
                ) : (
                  <p className="muted">没有已授权镜像。</p>
                )}
              </section>
            </div>
          </>
        )}
      </main>
    </ConsoleShell>
  );
}
