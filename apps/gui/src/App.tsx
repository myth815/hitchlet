import { RemoteWorkspace } from "./RemoteWorkspace.js";
import React from "react";
import {
  useWorkspaceNavigation,
  useWorkspaceView,
} from "./workspace-navigation.js";
import { makeClient, errorText, useBrowserSession } from "./browser-session.js";
import type { HitchletClient } from "@hitchlet/sdk";
import { AcquirePanel, LoginPanel, RecoveryPanel } from "./Panels.js";
import { TicketWorkspace, useTicketWorkspace } from "./ticket-workspace.js";
import { ManagementConsole } from "./ManagementConsole.js";
import { EventUpdates } from "./EventUpdates.js";
import { ConsoleShell } from "./ConsoleShell.js";
import { ArtifactSourcesWorkspace } from "./ArtifactSourcesWorkspace.js";
import { LegacyEnvironmentLink } from "./LegacyEnvironmentLink.js";
import { EnvironmentWorkspace, TopologyWorkspace } from "./Environments.js";
import { followWorkspaceLink, workspaceHref } from "./workspace-route.js";

type Health = Awaited<ReturnType<HitchletClient["health"]>>;

export function App({ client: injected }: { client?: HitchletClient }) {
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
  const [issuedCredential, setIssuedCredential] = React.useState("");
  const [health, setHealth] = React.useState<Health | null>(null);
  const [healthError, setHealthError] = React.useState("");
  const resetTickets = React.useRef<(() => void) | null>(null);
  const resetWorkspace = React.useCallback(() => {
    resetTickets.current?.();
    setLastTopologyRoute(null);
    setIssuedCredential("");
  }, [setLastTopologyRoute]);
  const {
    principal,
    principalRef,
    sessionEpoch,
    sessionReady,
    loginBusy,
    loginToken,
    setLoginToken,
    logoutStatus,
    login,
    logout,
    error,
    setError,
    notice,
    setNotice,
    captureError,
  } = useBrowserSession(client, replaceRoute, resetWorkspace);
  const {
    canManage,
    fullAdmin,
    canReadManagedTickets,
    managedTickets,
    tenantOnly,
    environmentHome,
    activePage,
    legacyEnvironmentId,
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

  const onCredentialIssued = React.useCallback(
    (token: string) => {
      if (
        fullAdmin &&
        renderEpoch === sessionEpoch.current &&
        principalRef.current?.consumerId === principal?.consumerId
      )
        setIssuedCredential(token);
    },
    [fullAdmin, principal, renderEpoch],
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
  const viewTitle = !principal
    ? "连接计算资源控制台"
    : view === "remote"
      ? "远程"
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
          remoteWorkbench
            ? "workbench-remote-page"
            : view === "topology"
              ? "workbench workbench-resource-page"
              : view === "sources"
                ? "workbench workbench-artifact-page"
                : "workbench"
        }
      >
        {!remoteWorkbench && view !== "topology" && view !== "sources" ? (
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
        {!remoteWorkbench && fullAdmin && issuedCredential ? (
          <section
            className={
              view === "topology" ? "panel resource-credential" : "panel"
            }
          >
            <h2>新控制 token（立即安全保存）</h2>
            <textarea
              aria-label="新控制 token"
              readOnly
              value={issuedCredential}
            />
            <p>
              旧 token
              与其会话已失效。此值仅在当前页面内存中显示，刷新页面后无法再次领取。
            </p>
            <button onClick={() => setIssuedCredential("")}>
              已保存，清除 token 显示
            </button>
          </section>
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
            onCredentialIssued={onCredentialIssued}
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
        {!remoteWorkbench && notice ? (
          <div className="notice" role="status">
            {notice}
          </div>
        ) : null}
        {!remoteWorkbench &&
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
        ) : !sessionReady ? (
          <LoginPanel
            token={loginToken}
            onToken={setLoginToken}
            onSubmit={login}
            loading
          />
        ) : !principal ? (
          <LoginPanel
            token={loginToken}
            onToken={setLoginToken}
            onSubmit={login}
            loading={false}
            submitting={loginBusy}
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
            {view === "landing" && legacyEnvironmentId ? (
              <LegacyEnvironmentLink
                client={client}
                environmentId={legacyEnvironmentId}
                consumerId={principal.consumerId}
                onResolved={workspace.followLegacyEnvironment}
                onUnauthorized={safeError}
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
                      onCredentialIssued={onCredentialIssued}
                      onUnauthorized={safeError}
                    />
                  )}
                  nodeActions={(
                    nodeId,
                    onTopologyRefresh,
                    topologyConnected,
                  ) => (
                    <ManagementConsole
                      key={nodeId}
                      client={client}
                      principal={principal}
                      connected={topologyConnected}
                      onCredentialIssued={onCredentialIssued}
                      nodeOperationsFor={nodeId}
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
            <div hidden={view !== "acquire"}>
              <AcquirePanel
                key={
                  view === "acquire" && route.requestedKind && route.nodeId
                    ? `${route.nodeId}:${route.requestedKind}`
                    : null
                }
                {...(view === "acquire" && route.nodeId && route.requestedKind
                  ? {
                      target: {
                        nodeId: route.nodeId,
                        kind: route.requestedKind,
                      },
                    }
                  : {})}
                images={workspace.images}
                canOperate={workspace.canOperate}
                busy={!!workspace.busy}
                blocked={workspace.pendingFor("acquire")}
                onAcquire={(request) => void workspace.acquire(request)}
                client={client}
                onError={safeError}
              />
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
