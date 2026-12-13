import { RemoteWorkspace } from "./RemoteWorkspace.js";
import React from "react";
import { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import type {
  AccessGrant,
  AuthenticatedPrincipal,
  AcquireRequest,
  ConsumerTicketSummary,
  ConsumerTicketView,
} from "@hitchlet/sdk";
import {
  cleanupLabel,
  consumerTicketLabel,
  dateLabel,
  phaseLabel,
  reasonLabel,
  terminalLabel,
} from "./format.js";
import {
  decodePrepared,
  forgetPrepared,
  readPrepared,
  savePrepared,
  type BrowserTicketCommand,
} from "./prepared.js";
import {
  AcquirePanel,
  LoginPanel,
  RecoveryPanel,
  TicketListPanel,
} from "./Panels.js";
import { ManagementConsole } from "./ManagementConsole.js";
import { EventUpdates } from "./EventUpdates.js";
import { ConsoleShell } from "./ConsoleShell.js";
import { ArtifactSourcesWorkspace } from "./ArtifactSourcesWorkspace.js";
import { LegacyEnvironmentLink } from "./LegacyEnvironmentLink.js";
import {
  EnvironmentWorkspace,
  TicketEnvironmentSection,
  TopologyWorkspace,
} from "./Environments.js";
import {
  followWorkspaceLink,
  workspaceHref,
  workspaceRoute,
  type WorkspaceRoute,
} from "./workspace-route.js";

const makeClient = () =>
  new HitchletClient(window.location.origin, {
    auth: { kind: "cookie", csrfToken: () => csrfCookie() },
  });

const inventoryScopes = [
  "tickets:read",
  "tickets:write",
  "tickets:revoke",
  "images:read",
  "events:read",
] as const;

function csrfCookie() {
  const part = document.cookie
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith("hitchlet_csrf="));
  return part ? decodeURIComponent(part.slice("hitchlet_csrf=".length)) : "";
}

const logoutPendingKey = "hitchlet.session.logout.pending";

/** Reads which account requested a logout that has not been confirmed. */
function readLogoutPending(): string | null {
  try {
    return window.sessionStorage.getItem(logoutPendingKey);
  } catch {
    return null;
  }
}

/** Remembers the account only, so reloading cannot silently reopen its workspace. */
function rememberLogoutPending(consumerId: string | null): void {
  try {
    if (consumerId) window.sessionStorage.setItem(logoutPendingKey, consumerId);
    else window.sessionStorage.removeItem(logoutPendingKey);
  } catch {
    // The current page still requires confirmation if session storage is unavailable.
  }
}

function errorText(error: unknown) {
  if (error instanceof ComputeClientError) {
    if (error.statusCode === 401)
      return "访问令牌无效或会话已过期，请重新登录。";
    if (error.code === "NETWORK_RESULT_UNKNOWN")
      return error.recovery.idempotencyKey
        ? "连接中断，操作结果尚未确认。请在待恢复操作中检查并恢复原请求。"
        : "连接中断，当前状态未知。请检查连接后重试读取。";
    if (error.code === "HTTP_ERROR")
      return "服务连接不可用，请检查控制器地址与连接后重试。";
    const action = (
      {
        WAIT_TIMEOUT: "等待超时只停止本地等待，Ticket 未被自动取消。",
        LEASE_VERSION_CONFLICT: "租约版本已变化，请刷新详情后再操作。",
        NOT_AUTHORIZED: "当前身份没有执行此操作的权限。",
        QUOTA_EXCEEDED: "申请超出当前配额，请调整资源或联系管理员。",
        NO_CAPACITY: "当前没有满足合同的容量，Ticket 可能继续排队。",
        ALREADY_CLAIMED: "此租约已接用，不能再次首次接用。",
        PREPARED_COMMAND_SAVE_FAILED:
          error.cause instanceof Error
            ? `${error.cause.message} 请恢复或确认旧请求结果后重试。`
            : "原请求未能保存，因此 SDK 没有发送它。请允许此站点使用会话存储后重试。",
        RENEWAL_PENDING: "续租仍在裁决中；原租期仍是唯一确认有效的截止时间。",
      } as Record<string, string>
    )[error.code];
    return `${error.message}（${error.code}）${action ? ` ${action}` : ""}`;
  }
  return error instanceof Error ? error.message : "请求失败，请稍后重试。";
}

type Health = Awaited<ReturnType<HitchletClient["health"]>>;

/** Read the exact allocation's cleanup receipt for a released Ticket. */
function TicketCleanupEvidence({
  client,
  id,
  leaseId,
  generation,
  environmentId,
}: {
  client: HitchletClient;
  id: string;
  leaseId: string;
  generation: number;
  environmentId: string;
}) {
  const [result, setResult] = React.useState<Awaited<
    ReturnType<HitchletClient["ticketEvidence"]["cleanupProof"]>
  > | null>(null);
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  async function read(): Promise<void> {
    setBusy(true);
    setMessage("");
    try {
      setResult(
        await client.ticketEvidence.cleanupProof(id, {
          leaseId,
          generation,
          expected: { allocationId: environmentId },
        }),
      );
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="workbench-section">
      <button
        className="secondary-button"
        disabled={busy}
        onClick={() => void read()}
      >
        读取归还证明
      </button>
      {message ? (
        <p className="error-inline" role="alert">
          {message}
        </p>
      ) : null}
      {result ? (
        <p role="status">
          已核实资源回收，额度已释放 · 原清理操作{" "}
          <code>{result.cleanupOperationId}</code>
        </p>
      ) : null}
    </div>
  );
}

export function App({ client: injected }: { client?: HitchletClient }) {
  const [client] = React.useState(() => injected ?? makeClient());
  const [principal, setPrincipal] =
    React.useState<AuthenticatedPrincipal | null>(null);
  const [sessionReady, setSessionReady] = React.useState(false);
  const [route, setRoute] = React.useState(() =>
    workspaceRoute(window.location),
  );
  const [lastTopologyRoute, setLastTopologyRoute] =
    React.useState<WorkspaceRoute | null>(null);
  const [refreshRevision, setRefreshRevision] = React.useState(0);
  const navigate = React.useCallback((href: string) => {
    if (window.location.pathname + window.location.search !== href)
      window.history.pushState(null, "", href);
    setRoute(workspaceRoute(window.location));
  }, []);
  const replaceRoute = React.useCallback((href: string) => {
    window.history.replaceState(null, "", href);
    setRoute(workspaceRoute(window.location));
  }, []);
  const finishNewRemoteShortcut = React.useCallback(
    () => replaceRoute(workspaceHref("remote")),
    [replaceRoute],
  );
  React.useEffect(() => {
    const readRoute = () => setRoute(workspaceRoute(window.location));
    window.addEventListener("popstate", readRoute);
    return () => window.removeEventListener("popstate", readRoute);
  }, []);
  const canManage =
    !!principal && ["admin", "operator", "viewer"].includes(principal.role);
  const fullAdmin =
    principal?.role === "admin" &&
    inventoryScopes.every((scope) => principal.scopes.includes(scope));
  const canReadManagedTickets =
    canManage && principal.scopes.includes("tickets:read");
  const managedTickets =
    route.page === "tickets" && route.managed && canReadManagedTickets;
  const tenantOnly = principal?.role === "consumer";
  const environmentHome = workspaceHref("environments", null, {
    scope: fullAdmin ? "managed" : null,
  });
  const activePage =
    route.page === "remote"
      ? "remote"
      : tenantOnly
        ? "tickets"
        : route.page === "sources" && !fullAdmin
          ? "environments"
          : route.page;
  const legacyEnvironmentId =
    tenantOnly && route.page === "environments" && route.view !== "acquire"
      ? route.id
      : null;
  const view =
    (principal && route.isHome) || legacyEnvironmentId
      ? "landing"
      : activePage === "sources" || activePage === "remote"
        ? activePage
        : route.view === "acquire" &&
            (tenantOnly || route.page === "environments")
          ? "acquire"
          : activePage === "tickets"
            ? managedTickets
              ? "managed-tickets"
              : "tickets"
            : fullAdmin &&
                (route.view === "topology" ||
                  route.view === "maintenance" ||
                  route.view === "artifact-sources" ||
                  (route.managed &&
                    !route.view &&
                    !route.id &&
                    route.environmentFilter === "active"))
              ? "topology"
              : route.view === "maintenance" && canManage
                ? "management"
                : "environments";
  const remoteReturn =
    view === "remote" && fullAdmin ? lastTopologyRoute : null;
  const topologyRoute = view === "topology" ? route : remoteReturn;
  React.useLayoutEffect(() => {
    if (view === "topology") setLastTopologyRoute(route);
    else if (view !== "remote" || !fullAdmin) setLastTopologyRoute(null);
  }, [view, route, fullAdmin]);
  const selectedId =
    view === "tickets" && route.page === "tickets" ? route.id : null;
  const ticketSelection = React.useRef({ id: selectedId });
  if (ticketSelection.current.id !== selectedId)
    ticketSelection.current = { id: selectedId };
  const { phase, cursor } = route;
  const listScope = view === "tickets" ? JSON.stringify([phase, cursor]) : null;
  const activeListScope = React.useRef(listScope);
  activeListScope.current = listScope;
  const acquireHref = workspaceHref(
    tenantOnly ? "tickets" : "environments",
    null,
    {
      view: "acquire",
    },
  );
  const [loginBusy, setLoginBusy] = React.useState(false);
  const logoutOwner = React.useRef(readLogoutPending());
  const [logoutStatus, setLogoutStatus] = React.useState<
    "idle" | "pending" | "unconfirmed"
  >(() => (logoutOwner.current ? "unconfirmed" : "idle"));
  const logoutStatusRef = React.useRef(logoutStatus);
  logoutStatusRef.current = logoutStatus;
  const authRequest = React.useRef<"login" | "logout" | null>(null);
  const sessionCookie = React.useRef<string | null>(null);
  const [issuedCredential, setIssuedCredential] = React.useState("");
  const [health, setHealth] = React.useState<Health | null>(null);
  const [healthError, setHealthError] = React.useState("");
  const [tickets, setTickets] = React.useState<
    readonly ConsumerTicketSummary[]
  >([]);
  const [listLoading, setListLoading] = React.useState(false);
  const [listError, setListError] = React.useState("");
  const previousCursors = React.useRef(new Map<string, string | null>());
  const previousCursor = cursor
    ? previousCursors.current.get(JSON.stringify([phase, cursor]))
    : undefined;
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<ConsumerTicketView | null>(null);
  const [detailError, setDetailError] = React.useState("");
  const [images, setImages] = React.useState<
    Awaited<ReturnType<typeof client.images.list>>["items"]
  >([]);
  const [commands, setCommands] = React.useState<
    readonly ReturnType<typeof readPrepared>[number][]
  >([]);
  const [busy, setBusy] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const [savedGrant, setGrant] = React.useState<{
    ticketId: string;
    leaseId: string;
    generation: number;
    host: string;
    port: number;
    username: string;
    secret: string;
    protocol: "ssh" | "rdp" | "vnc";
    hostKeyFingerprint: string | null;
    expiresAt: string;
  } | null>(null);
  const [loginToken, setLoginToken] = React.useState("");
  const principalRef = React.useRef(principal);
  const sessionEpoch = React.useRef(0);
  principalRef.current = principal;
  const listRequest = React.useRef(0);
  const detailRequest = React.useRef(0);
  const writeLock = React.useRef(false);
  const accessTimer = React.useRef<number | undefined>(undefined);

  React.useEffect(() => {
    return () => {
      if (accessTimer.current !== undefined)
        window.clearTimeout(accessTimer.current);
    };
  }, []);

  const clearSession = React.useCallback(() => {
    sessionEpoch.current += 1;
    principalRef.current = null;
    if (accessTimer.current !== undefined) {
      window.clearTimeout(accessTimer.current);
      accessTimer.current = undefined;
    }
    setPrincipal(null);
    setLastTopologyRoute(null);
    setTickets([]);
    setNextCursor(null);
    previousCursors.current.clear();
    setListLoading(false);
    setListError("");
    setImages([]);
    setDetail(null);
    setDetailError("");
    setCommands([]);
    setGrant(null);
    setIssuedCredential("");
    setBusy("");
    setNotice("");
    setError("");
    writeLock.current = false;
  }, []);
  const expireSession = React.useCallback(() => {
    clearSession();
    setNotice("会话已失效，请重新登录。");
  }, [clearSession]);
  const captureError = React.useCallback(
    (e: unknown) => {
      if (e instanceof ComputeClientError && e.statusCode === 401) {
        expireSession();
        return;
      }
      setError(errorText(e));
    },
    [expireSession],
  );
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
  const followLegacyEnvironment = React.useCallback(
    (ticketId: string | null) => {
      if (
        renderEpoch !== sessionEpoch.current ||
        principalRef.current?.consumerId !== principal?.consumerId
      )
        return;
      if (!ticketId) setNotice("当前账户下找不到此环境对应的 Ticket。");
      replaceRoute(workspaceHref("tickets", ticketId));
    },
    [principal, renderEpoch, replaceRoute],
  );

  React.useEffect(() => {
    if (!principal) return;
    const ticketsHome = workspaceHref("tickets");
    if (route.isHome) {
      replaceRoute(tenantOnly ? ticketsHome : environmentHome);
      return;
    }
    if (!tenantOnly || route.page === "remote") return;
    if (route.page === "tickets") {
      if (route.managed)
        replaceRoute(
          workspaceHref("tickets", route.id, {
            view: route.view,
            phase: route.phase,
          }),
        );
      return;
    }
    if (!legacyEnvironmentId)
      replaceRoute(route.view === "acquire" ? acquireHref : ticketsHome);
  }, [
    principal,
    route,
    tenantOnly,
    legacyEnvironmentId,
    environmentHome,
    acquireHref,
    replaceRoute,
  ]);

  React.useEffect(() => {
    let active = true;

    async function restoreSession(initial: boolean): Promise<void> {
      if (authRequest.current || logoutStatusRef.current !== "idle") {
        if (initial) setSessionReady(true);
        return;
      }
      const marker = csrfCookie();
      if (!initial && marker === sessionCookie.current) return;
      sessionCookie.current = marker;
      if (!initial) {
        clearSession();
        replaceRoute("/");
        setSessionReady(false);
      }
      const epoch = sessionEpoch.current;
      try {
        const authenticated = await client.session.me();
        if (active && epoch === sessionEpoch.current && marker === csrfCookie())
          setPrincipal(authenticated);
      } catch (error) {
        if (
          active &&
          epoch === sessionEpoch.current &&
          marker === csrfCookie() &&
          !(error instanceof ComputeClientError && error.statusCode === 401)
        ) {
          sessionCookie.current = null;
          setError(errorText(error));
        }
      } finally {
        if (active && epoch === sessionEpoch.current) {
          if (marker === csrfCookie()) setSessionReady(true);
          else void restoreSession(false);
        }
      }
    }

    function syncSharedSession(): void {
      void restoreSession(false);
    }

    void restoreSession(true);
    window.addEventListener("focus", syncSharedSession);
    window.addEventListener("pageshow", syncSharedSession);
    return () => {
      active = false;
      window.removeEventListener("focus", syncSharedSession);
      window.removeEventListener("pageshow", syncSharedSession);
    };
  }, [client, clearSession, replaceRoute]);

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

  const refreshList = React.useCallback(async () => {
    if (!principal || !listScope || activeListScope.current !== listScope)
      return;
    const epoch = sessionEpoch.current;
    const request = ++listRequest.current;
    setListLoading(true);
    try {
      const result = await client.tickets.list({
        ...(cursor ? { cursor } : {}),
        ...(phase ? { phase } : {}),
      });
      if (
        epoch === sessionEpoch.current &&
        listScope === activeListScope.current &&
        request === listRequest.current
      ) {
        setTickets(result.items);
        setNextCursor(result.nextCursor);
        setListError("");
      }
    } catch (e) {
      if (
        epoch === sessionEpoch.current &&
        listScope === activeListScope.current &&
        request === listRequest.current
      ) {
        setListError(errorText(e));
        captureError(e);
      }
    } finally {
      if (
        epoch === sessionEpoch.current &&
        listScope === activeListScope.current &&
        request === listRequest.current
      )
        setListLoading(false);
    }
  }, [client, principal, cursor, phase, captureError, listScope]);

  React.useEffect(() => {
    if (!principal) return;
    let active = true;
    const epoch = sessionEpoch.current;
    setImages([]);
    void client.images
      .list()
      .then((result) => {
        if (active && epoch === sessionEpoch.current) setImages(result.items);
      })
      .catch((e) => {
        if (active && epoch === sessionEpoch.current) safeError(e);
      });
    return () => {
      active = false;
    };
  }, [principal, client, safeError]);

  React.useEffect(() => {
    if (principal) setCommands(readPrepared(principal.consumerId));
  }, [principal]);

  React.useEffect(() => {
    if (!principal || view !== "tickets") return;
    setTickets([]);
    setNextCursor(null);
    setListError("");
    void refreshList();
    const timer = window.setInterval(() => {
      void refreshList();
    }, 8_000);
    return () => {
      window.clearInterval(timer);
      listRequest.current += 1;
    };
  }, [principal, refreshList, view]);

  const refreshDetail = React.useCallback(
    async (id: string) => {
      const selection = ticketSelection.current;
      if (selection.id !== id) return;
      const epoch = sessionEpoch.current;
      const request = ++detailRequest.current;
      try {
        const value = await client.tickets.get(id);
        if (
          epoch === sessionEpoch.current &&
          selection === ticketSelection.current &&
          request === detailRequest.current
        ) {
          setDetail(value);
          setDetailError("");
        }
      } catch (e) {
        if (
          epoch === sessionEpoch.current &&
          selection === ticketSelection.current &&
          request === detailRequest.current
        ) {
          setDetailError(errorText(e));
          if (e instanceof ComputeClientError) {
            if (e.statusCode === 401) captureError(e);
            if (e.statusCode === 403 || e.statusCode === 404) {
              setDetail(null);
              setGrant(null);
            }
          }
        }
      }
    },
    [client, captureError],
  );

  React.useEffect(() => {
    setDetail(null);
    setDetailError("");
    setGrant(null);
    if (accessTimer.current !== undefined)
      window.clearTimeout(accessTimer.current);
    if (!selectedId || !principal) return;
    void refreshDetail(selectedId);
    const timer = window.setInterval(() => {
      void refreshDetail(selectedId);
    }, 5_000);
    return () => {
      window.clearInterval(timer);
      detailRequest.current += 1;
    };
  }, [selectedId, principal, refreshDetail]);

  React.useEffect(() => {
    if (detail?.status === "ready" && detail.lease?.state === "active") return;
    if (accessTimer.current !== undefined) {
      window.clearTimeout(accessTimer.current);
      accessTimer.current = undefined;
    }
    setGrant(null);
  }, [detail?.status, detail?.lease?.state]);

  const completeCommand = (consumerId: string, key: string) => {
    forgetPrepared(consumerId, key);
    if (principalRef.current?.consumerId === consumerId)
      setCommands(readPrepared(consumerId));
  };
  const prepareCommand = (consumerId: string) => {
    const epoch = sessionEpoch.current;
    let key: string | undefined;
    return {
      onPrepared: async (command: BrowserTicketCommand): Promise<void> => {
        if (
          epoch !== sessionEpoch.current ||
          principalRef.current?.consumerId !== consumerId
        )
          throw new Error(
            "The active consumer session changed before this request was sent.",
          );
        savePrepared(consumerId, command);
        key = command.idempotencyKey;
        setCommands(readPrepared(consumerId));
      },
      confirm: () => {
        if (key) completeCommand(consumerId, key);
      },
    };
  };
  const runWrite = async <T,>(
    label: string,
    action: () => Promise<T>,
    success?: (result: T) => void,
  ) => {
    if (writeLock.current) return;
    const epoch = sessionEpoch.current;
    writeLock.current = true;
    setBusy(label);
    setError("");
    setNotice("");
    try {
      const result = await action();
      if (epoch === sessionEpoch.current) success?.(result);
    } catch (e) {
      if (epoch !== sessionEpoch.current) return;
      if (
        e instanceof ComputeClientError &&
        !e.retryable &&
        e.operationOutcome === "rejected" &&
        e.recovery.idempotencyKey &&
        principal
      )
        completeCommand(principal.consumerId, e.recovery.idempotencyKey);
      captureError(e);
    } finally {
      if (epoch === sessionEpoch.current) {
        writeLock.current = false;
        setBusy("");
      }
    }
  };

  async function login(event: React.FormEvent) {
    event.preventDefault();
    if (authRequest.current || logoutStatusRef.current !== "idle") return;
    authRequest.current = "login";
    setLoginBusy(true);
    const token = loginToken;
    setLoginToken("");
    setError("");
    setNotice("");
    try {
      const authenticated = await client.session.create(token);
      clearSession();
      sessionCookie.current = csrfCookie();
      setPrincipal(authenticated);
    } catch (error) {
      setError(errorText(error));
    } finally {
      authRequest.current = null;
      setLoginBusy(false);
    }
  }

  async function logout(): Promise<void> {
    if (authRequest.current) return;
    const retry = logoutStatusRef.current === "unconfirmed";
    const owner = logoutOwner.current ?? principalRef.current?.consumerId;
    if (!owner) return;
    const previousMarker = sessionCookie.current;
    authRequest.current = "logout";
    logoutOwner.current = owner;
    rememberLogoutPending(owner);
    setLogoutStatus("pending");
    clearSession();
    replaceRoute("/");
    let replacement: AuthenticatedPrincipal | null = null;
    try {
      if (retry) {
        const marker = csrfCookie();
        const current = await client.session.me();
        if (marker !== csrfCookie()) {
          setLogoutStatus("unconfirmed");
          return;
        }
        if (
          current.consumerId !== owner ||
          (previousMarker !== null && marker !== previousMarker)
        )
          replacement = current;
      }
      if (!replacement) await client.session.logout();
    } catch (error) {
      if (!(error instanceof ComputeClientError && error.statusCode === 401)) {
        setLogoutStatus("unconfirmed");
        return;
      }
    } finally {
      authRequest.current = null;
    }
    sessionCookie.current = csrfCookie();
    logoutOwner.current = null;
    rememberLogoutPending(null);
    setLogoutStatus("idle");
    if (replacement) {
      setPrincipal(replacement);
      setNotice("浏览器已切换账号，已加载当前会话。");
    } else {
      setNotice("已退出会话。现有 Ticket 和租约不会因此自动取消或释放。");
    }
  }

  async function acquire(request: AcquireRequest) {
    if (!principal) return;
    await runWrite(
      "申请提交中",
      async () => {
        const preparation = prepareCommand(principal.consumerId);
        const receipt = await client.tickets.acquire(request, {
          onPrepared: preparation.onPrepared,
        });
        preparation.confirm();
        return receipt;
      },
      (receipt) => {
        setNotice("申请已受理；准备环境状态以服务端 Ticket 为准。");
        navigate(workspaceHref("tickets", receipt.ticket.id));
      },
    );
  }

  const ticket = detail?.id === selectedId ? detail : null;
  const lease = ticket?.lease;
  const currentAccess = React.useRef<{
    ticketId: string;
    leaseId: string;
    generation: number;
  } | null>(null);
  currentAccess.current =
    ticket?.status === "ready" && lease?.state === "active"
      ? { ticketId: ticket.id, leaseId: lease.id, generation: lease.generation }
      : null;
  const grant =
    savedGrant &&
    savedGrant.ticketId === currentAccess.current?.ticketId &&
    savedGrant.leaseId === currentAccess.current.leaseId &&
    savedGrant.generation === currentAccess.current.generation
      ? savedGrant
      : null;
  const accessSelection = ticketSelection.current;
  /**
   * Shows credentials in memory for the same visible allocation and session.
   * @param value - The validated current or recovered access grant.
   * @param selection - Ticket selection when the operation began.
   * @returns Whether the current view could show the grant.
   */
  function showAccessGrant(
    value: AccessGrant,
    selection: { readonly id: string | null },
  ): boolean {
    const current = currentAccess.current;
    if (
      selection !== ticketSelection.current ||
      value.ticketId !== current?.ticketId ||
      value.leaseId !== current.leaseId ||
      value.generation !== current.generation
    )
      return false;
    const auth = value.authentication;
    const secret =
      auth.kind === "ephemeral_password"
        ? auth.password
        : auth.kind === "ssh_certificate"
          ? auth.certificate
          : auth.kind === "ephemeral_private_key"
            ? auth.privateKey
            : auth.publicKeyFingerprint;
    setGrant({
      ticketId: value.ticketId,
      leaseId: value.leaseId,
      generation: value.generation,
      host: value.access.host,
      port: value.access.port,
      username: value.access.username,
      secret,
      protocol: value.access.protocol,
      hostKeyFingerprint: value.access.hostKeyFingerprint,
      expiresAt: value.access.expiresAt,
    });
    if (accessTimer.current !== undefined)
      window.clearTimeout(accessTimer.current);
    accessTimer.current = window.setTimeout(() => setGrant(null), 60_000);
    setNotice(
      health?.executionMode === "simulator"
        ? "访问材料仅在本页内存显示 60 秒。Simulator 没有可连接的远程端点。"
        : "访问材料仅在本页内存显示 60 秒，请及时妥善保存。",
    );
    return true;
  }

  /**
   * Replays a supported saved command under the current consumer session.
   * @param item - Original command saved before transmission.
   */
  async function resumeCommand(
    item: ReturnType<typeof readPrepared>[number],
  ): Promise<void> {
    if (!principal) return;
    const command = decodePrepared(item.command);
    if (command === undefined) return;
    const consumerId = principal.consumerId;
    if (command.kind === "access") {
      const selection = ticketSelection.current;
      if (selection.id !== command.ticketId) {
        navigate(workspaceHref("tickets", command.ticketId));
        setNotice("已打开原票。票据显示可用后，可恢复访问材料。");
        return;
      }
      if (currentAccess.current?.ticketId !== command.ticketId) {
        setNotice("请先确认原票的租约处于可用状态。");
        return;
      }
      await runWrite(
        "恢复访问材料中",
        () => client.ticketCapabilities.resumeAccess(command),
        (value) => {
          if (showAccessGrant(value, selection))
            completeCommand(consumerId, command.idempotencyKey);
          else setNotice("已读回原回执。请打开原票后恢复访问材料。");
        },
      );
      return;
    }
    await runWrite(
      "恢复原请求中",
      async (): Promise<string> => {
        const options = { idempotencyKey: command.idempotencyKey };
        if (command.kind === "acquire") {
          const receipt = await client.tickets.acquire(
            command.request,
            options,
          );
          return receipt.ticket.id;
        }
        const current = await client.tickets.end(command.ticketId, options);
        return current.id;
      },
      (ticketId) => {
        completeCommand(consumerId, command.idempotencyKey);
        setNotice("已取得原请求的服务端结果。");
        navigate(workspaceHref("tickets", ticketId));
        void refreshDetail(ticketId);
      },
    );
  }
  const canOperate =
    !!principal &&
    principal.role !== "viewer" &&
    principal.scopes.includes("tickets:write") &&
    !healthError &&
    health?.recoveryState === "ready";
  const canRequestTermination =
    !!principal &&
    principal.role !== "viewer" &&
    principal.scopes.includes("tickets:write") &&
    ticket?.consumerId === principal.consumerId;
  const canAccess =
    canOperate &&
    ticket?.status === "ready" &&
    ticket.acceptedRequest.access.protocol !== "none" &&
    lease?.state === "active" &&
    !!lease.claimedAt;
  const canEnd =
    canRequestTermination &&
    (ticket?.status === "pending" || ticket?.status === "ready");
  const pendingFor = (kind: BrowserTicketCommand["kind"], ticketId?: string) =>
    commands.some((item) => {
      const command = decodePrepared(item.command);
      return (
        command?.kind === kind &&
        (!ticketId || ("ticketId" in command && command.ticketId === ticketId))
      );
    });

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
  const nextStep = !ticket
    ? ""
    : {
        pending:
          ticket.progress === "queued"
            ? "等待可用容量。"
            : "Hitchlet 正在准备环境。",
        ready: "环境已可用。用完后可以主动归还。",
        closing:
          ticket.cleanupStatus === "blocked"
            ? "回收仍在核对，请查看后续进度。"
            : "环境正在回收，完成后会更新这张票。",
        closed: "这张票已结束。",
        failed: "环境未能交付，请查看票据原因。",
      }[ticket.status];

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
              onRefresh={() => {
                setRefreshRevision((value) => value + 1);
                if (view === "tickets") void refreshList();
                if (selectedId) void refreshDetail(selectedId);
              }}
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
        error !== listError ? (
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
                commands={commands}
                busy={!!busy}
                onResume={(command) => void resumeCommand(command)}
              />
            ) : null}
            {view === "landing" && legacyEnvironmentId ? (
              <LegacyEnvironmentLink
                client={client}
                environmentId={legacyEnvironmentId}
                consumerId={principal.consumerId}
                onResolved={followLegacyEnvironment}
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
              <div className="workbench-grid">
                <TicketListPanel
                  tickets={tickets}
                  loading={listLoading}
                  error={listError}
                  phase={phase}
                  hasCursor={cursor !== null}
                  hasPreviousCursor={previousCursor !== undefined}
                  nextCursor={nextCursor}
                  selectedId={selectedId}
                  onRefresh={() => void refreshList()}
                  onPhase={(next) => {
                    navigate(
                      workspaceHref("tickets", selectedId, { phase: next }),
                    );
                  }}
                  onPrevious={() => {
                    navigate(
                      workspaceHref("tickets", selectedId, {
                        phase,
                        cursor: previousCursor ?? null,
                      }),
                    );
                  }}
                  onNext={() => {
                    if (!nextCursor) return;
                    previousCursors.current.set(
                      JSON.stringify([phase, nextCursor]),
                      cursor,
                    );
                    navigate(
                      workspaceHref("tickets", selectedId, {
                        phase,
                        cursor: nextCursor,
                      }),
                    );
                  }}
                  onSelect={(id) =>
                    navigate(workspaceHref("tickets", id, { phase, cursor }))
                  }
                  onAcquire={() => navigate(acquireHref)}
                />
                {ticket ? (
                  <section
                    className="detail-section workbench-detail"
                    aria-label="Ticket 详情"
                    data-ticket-id={ticket.id}
                  >
                    <div className="section-title-row">
                      <div>
                        <div className="section-kicker">Ticket 详情</div>
                        <h2>
                          {consumerTicketLabel(ticket.status, ticket.progress)}
                          {!tenantOnly ? (
                            <span className="version-tag">
                              v{ticket.version}
                            </span>
                          ) : null}
                        </h2>
                      </div>
                      <button
                        className="quiet-button"
                        onClick={() => {
                          void refreshDetail(ticket.id);
                          if (tenantOnly)
                            setRefreshRevision((value) => value + 1);
                        }}
                      >
                        刷新详情 ↻
                      </button>
                    </div>
                    <div className="ticket-id">{ticket.id}</div>
                    {!tenantOnly ? (
                      <div className="workbench-actions">
                        {ticket.environmentId ? (
                          <a
                            className="workbench-link"
                            href={workspaceHref(
                              "environments",
                              ticket.environmentId,
                              {
                                show:
                                  ticket.phase === "released" ? "all" : null,
                              },
                            )}
                            onClick={(event) =>
                              followWorkspaceLink(event, navigate)
                            }
                          >
                            查看环境
                          </a>
                        ) : (
                          <span className="muted">暂无已关联的环境</span>
                        )}
                      </div>
                    ) : null}
                    <dl className="workbench-facts">
                      <div>
                        <dt>申请</dt>
                        <dd>{dateLabel(ticket.createdAt)}</dd>
                      </div>
                      {ticket.status === "ready" && ticket.readyAt ? (
                        <div>
                          <dt>环境就绪</dt>
                          <dd>{dateLabel(ticket.readyAt)}</dd>
                        </div>
                      ) : null}
                      {!tenantOnly && lease?.claimedAt ? (
                        <div>
                          <dt>接用</dt>
                          <dd>{dateLabel(lease.claimedAt)}</dd>
                        </div>
                      ) : null}
                      {ticket.releasedAt ? (
                        <div>
                          <dt>归还完成</dt>
                          <dd>{dateLabel(ticket.releasedAt)}</dd>
                        </div>
                      ) : null}
                    </dl>
                    {!tenantOnly ? (
                      <ol className="lifecycle-steps" aria-label="环境生命周期">
                        {(
                          [
                            "queued",
                            "reserved",
                            "provisioning",
                            "ready",
                            "releasing",
                            "released",
                          ] as const
                        ).map((step) => (
                          <li
                            key={step}
                            aria-current={
                              ticket.phase === step ? "step" : undefined
                            }
                          >
                            {step === "ready" && lease?.claimedAt
                              ? "使用中"
                              : phaseLabel(step)}
                          </li>
                        ))}
                      </ol>
                    ) : null}
                    <div className="next-step">
                      <b>下一步</b>
                      <p>{nextStep}</p>
                      {ticket.status === "ready" && ticket.expiresAt ? (
                        <p>
                          <strong>可用至 {dateLabel(ticket.expiresAt)}</strong>
                        </p>
                      ) : null}
                      {ticket.terminalReason ? (
                        <p>{terminalLabel(ticket.terminalReason)}</p>
                      ) : ticket.reason ? (
                        <p>{reasonLabel(ticket.reason)}</p>
                      ) : null}
                    </div>
                    {tenantOnly ? (
                      <TicketEnvironmentSection
                        client={client}
                        ticketId={ticket.id}
                        environmentId={
                          ticket.status === "pending"
                            ? null
                            : ticket.environmentId
                        }
                        refreshRevision={refreshRevision}
                        onUnauthorized={safeError}
                      />
                    ) : null}
                    {!tenantOnly ? (
                      <details className="technical-details">
                        <summary>资源、放置与租约明细</summary>
                        {ticket.networkMode === "trusted_nat" ? (
                          <p>
                            受信任 NAT：可访问网络资源，不提供强网络隔离，不实施
                            Profile 来源、出口或 IPv6 限制。
                          </p>
                        ) : ticket.networkMode === "isolated_vm" ? (
                          <p>
                            Softnet 强隔离：按冻结网络 Profile
                            实施来源和出口限制。
                          </p>
                        ) : null}
                        <div className="detail-grid">
                          <div>
                            <small>镜像版本</small>
                            <b>{ticket.acceptedRequest.image.versionId}</b>
                          </div>
                          <div>
                            <small>资源合同 · request / limit</small>
                            <b>
                              {
                                ticket.acceptedRequest.resources.request
                                  .cpuMillis
                              }{" "}
                              /{" "}
                              {ticket.acceptedRequest.resources.limit.cpuMillis}
                              m CPU ·{" "}
                              {
                                ticket.acceptedRequest.resources.request
                                  .memoryMiB
                              }{" "}
                              /{" "}
                              {ticket.acceptedRequest.resources.limit.memoryMiB}{" "}
                              MiB 内存 ·{" "}
                              {
                                ticket.acceptedRequest.resources.request
                                  .scratchMiB
                              }{" "}
                              /{" "}
                              {
                                ticket.acceptedRequest.resources.limit
                                  .scratchMiB
                              }{" "}
                              MiB 临时盘
                            </b>
                            <span>
                              {ticket.acceptedRequest.resources
                                .scratchEnforcement === "required"
                                ? "要求硬限额"
                                : "空间预算，不保证硬限额"}
                            </span>
                          </div>
                          {!tenantOnly ? (
                            <div>
                              <small>放置</small>
                              <b>
                                {ticket.placement
                                  ? `${ticket.placement.guestOs ?? "OS 未报告"} · ${ticket.placement.architecture} · ${ticket.placement.provider}`
                                  : "尚未分配"}
                              </b>
                              <span>
                                {ticket.placement
                                  ? `Node ${ticket.placement.nodeId}`
                                  : "等待调度"}
                              </span>
                            </div>
                          ) : null}
                          <div>
                            <small>Lease generation / version</small>
                            <b>
                              {lease
                                ? `${lease.generation} / ${lease.version}`
                                : "尚未建立"}
                            </b>
                            <span>
                              接用：
                              {lease?.claimedAt
                                ? dateLabel(lease.claimedAt)
                                : "尚未接用"}
                            </span>
                          </div>
                          <div>
                            <small>首次接用截止</small>
                            <b>{dateLabel(lease?.claimBy ?? null)}</b>
                          </div>
                          <div>
                            <small>当前到期 / 总寿命截止</small>
                            <b>{dateLabel(lease?.expiresAt ?? null)}</b>
                            <span>
                              续租上限：{dateLabel(lease?.renewUntil ?? null)}
                            </span>
                          </div>
                        </div>
                      </details>
                    ) : null}
                    {!tenantOnly ? (
                      <div className="explain-box">
                        <b>
                          环境状态：
                          {
                            (
                              {
                                unknown: "尚未查实",
                                preparing: "准备中",
                                healthy: "正常",
                                degraded: "异常",
                                lost: "已失联",
                              } as const
                            )[ticket.health.state]
                          }
                        </b>
                        <p>
                          技术健康只说明执行环境的观测结果，不代表你的业务任务成功或数据已保存。
                        </p>
                        {ticket.scheduling.reasonCodes.length ? (
                          <p>
                            等待原因：
                            {ticket.scheduling.reasonCodes
                              .map(reasonLabel)
                              .join("、")}
                          </p>
                        ) : null}
                        {ticket.cleanupBlockedResources.length ? (
                          <p className="error-inline">
                            回收阻塞：
                            {ticket.cleanupBlockedResources
                              .flatMap((r) => r.reasonCodes)
                              .map(reasonLabel)
                              .join("、") || "资源仍未查实"}
                          </p>
                        ) : null}
                        <p>
                          终止原因：{terminalLabel(ticket.terminalReason)} ·
                          清理：
                          {cleanupLabel(ticket.cleanupStatus)}
                          {ticket.releasedAt
                            ? `（${dateLabel(ticket.releasedAt)}）`
                            : ""}
                        </p>
                      </div>
                    ) : null}
                    <div className="action-area">
                      <div className="action-buttons">
                        <button
                          className="secondary-button"
                          disabled={
                            !canAccess ||
                            !!busy ||
                            pendingFor("access", ticket.id)
                          }
                          onClick={() =>
                            void runWrite(
                              "获取访问材料中",
                              async () => {
                                const preparation = prepareCommand(
                                  principal.consumerId,
                                );
                                const value =
                                  await client.ticketCapabilities.getAccess(
                                    ticket.id,
                                    {
                                      onPrepared: preparation.onPrepared,
                                    },
                                  );
                                preparation.confirm();
                                return value;
                              },
                              (value) =>
                                showAccessGrant(value, accessSelection),
                            )
                          }
                        >
                          获取访问材料
                        </button>
                        {canAccess ? (
                          <a
                            className="workbench-link"
                            href={workspaceHref("remote", null, {
                              target: "lease:" + ticket.id,
                              connect: "1",
                            })}
                            onClick={(event) =>
                              followWorkspaceLink(event, navigate)
                            }
                          >
                            网页远程
                          </a>
                        ) : null}
                        {canEnd ? (
                          <button
                            className="danger-button"
                            disabled={!!busy || pendingFor("end", ticket.id)}
                            onClick={() => {
                              const message =
                                ticket.status === "ready"
                                  ? "确认已保存所需数据并归还环境？Hitchlet 将回收临时资源。"
                                  : "撤回这张 Ticket 的申请？";
                              if (!window.confirm(message)) return;
                              void runWrite(
                                "结束申请中",
                                async () => {
                                  const preparation = prepareCommand(
                                    principal.consumerId,
                                  );
                                  const current = await client.tickets.end(
                                    ticket.id,
                                    { onPrepared: preparation.onPrepared },
                                  );
                                  preparation.confirm();
                                  return current;
                                },
                                (current) => {
                                  setNotice(
                                    current.status === "closing"
                                      ? "已受理，环境正在回收。"
                                      : "Ticket 已结束。",
                                  );
                                  void refreshDetail(ticket.id);
                                  void refreshList();
                                },
                              );
                            }}
                          >
                            {ticket.status === "ready"
                              ? "归还环境"
                              : "撤回申请"}
                          </button>
                        ) : null}
                      </div>
                      {grant ? (
                        <div className="access-card">
                          <b>短期访问材料 · {grant.protocol}</b>
                          <p>
                            {grant.protocol} {grant.username}@{grant.host}:
                            {grant.port}
                          </p>
                          {grant.protocol === "ssh" ? (
                            <p>
                              SSH 主机指纹：
                              {grant.hostKeyFingerprint ??
                                "服务未提供（不可据此验证主机身份）"}
                            </p>
                          ) : null}
                          <p>{grant.secret}</p>
                          <small>
                            有效至 {dateLabel(grant.expiresAt)} ·
                            请妥善复制，关闭详情或 60 秒后自动隐藏。
                          </small>
                          <button
                            className="secondary-button"
                            onClick={() =>
                              void navigator.clipboard?.writeText(
                                [
                                  `Protocol: ${grant.protocol}`,
                                  `Host: ${grant.host}`,
                                  `Port: ${grant.port}`,
                                  `Username: ${grant.username}`,
                                  `Expires: ${grant.expiresAt}`,
                                  `Credential: ${grant.secret}`,
                                  ...(grant.protocol === "ssh"
                                    ? [
                                        `Host key fingerprint: ${grant.hostKeyFingerprint ?? "not provided"}`,
                                      ]
                                    : []),
                                ].join("\n"),
                              )
                            }
                          >
                            复制访问材料
                          </button>
                          <button
                            className="quiet-button"
                            onClick={() => {
                              if (accessTimer.current !== undefined)
                                window.clearTimeout(accessTimer.current);
                              setGrant(null);
                            }}
                          >
                            隐藏
                          </button>
                          <p className="muted">
                            {health?.executionMode === "simulator"
                              ? "当前 Simulator 不提供真实 Docker/SSH 连接；此材料只展示测试访问合同。"
                              : "使用上方短期材料连接环境；请勿将凭据分享给无关人员。"}
                          </p>
                        </div>
                      ) : null}
                    </div>
                    {ticket.phase === "released" &&
                    ticket.cleanupStatus === "complete" &&
                    lease &&
                    ticket.environmentId ? (
                      <TicketCleanupEvidence
                        key={`${ticket.id}:${lease.id}:${lease.generation}`}
                        client={client}
                        id={ticket.id}
                        leaseId={lease.id}
                        generation={lease.generation}
                        environmentId={ticket.environmentId}
                      />
                    ) : null}
                  </section>
                ) : null}
                {!ticket ? (
                  <section
                    className="workbench-detail workbench-empty"
                    role={detailError ? "alert" : "status"}
                  >
                    {selectedId
                      ? detailError || "正在读取 Ticket 详情…"
                      : "从列表选择一张 Ticket 查看详情。"}
                  </section>
                ) : null}
              </div>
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
                images={images}
                canOperate={canOperate}
                busy={!!busy}
                blocked={pendingFor("acquire")}
                onAcquire={(request) => void acquire(request)}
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
                {images.length ? (
                  <div className="catalog-grid">
                    {images.map((image) => (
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
