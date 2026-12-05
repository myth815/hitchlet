import React from "react";
import { ComputeClientError, HitchletClient } from "@hitchlet/sdk";
import type {
  AuthenticatedPrincipal,
  AcquireRequest,
  PreparedTicketCommand,
  TicketSummary,
  TicketView,
} from "@hitchlet/sdk";
import {
  cleanupLabel,
  dateLabel,
  phaseLabel,
  reasonLabel,
  terminalLabel,
} from "./format.js";
import {
  forgetPrepared,
  preparedHint,
  readPrepared,
  savePrepared,
} from "./prepared.js";
import {
  AcquirePanel,
  HealthPanel,
  LoginPanel,
  RecoveryPanel,
  TicketListPanel,
} from "./Panels.js";
import { ManagementConsole } from "./ManagementConsole.js";
import { EventUpdates } from "./EventUpdates.js";
import { ConsoleShell } from "./ConsoleShell.js";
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
    ReturnType<HitchletClient["tickets"]["cleanupProof"]>
  > | null>(null);
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  async function read(): Promise<void> {
    setBusy(true);
    setMessage("");
    try {
      setResult(
        await client.tickets.cleanupProof(id, {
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
  const activePage = tenantOnly ? "tickets" : route.page;
  const legacyEnvironmentId =
    tenantOnly && route.page === "environments" && route.view !== "acquire"
      ? route.id
      : null;
  const view =
    (principal && route.isHome) || legacyEnvironmentId
      ? "landing"
      : route.view === "acquire" &&
          (tenantOnly || route.page === "environments")
        ? "acquire"
        : activePage === "tickets"
          ? managedTickets
            ? "managed-tickets"
            : "tickets"
          : route.view === "topology" && fullAdmin
            ? "topology"
            : route.view === "maintenance" && canManage
              ? "management"
              : "environments";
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
  const [healthRefresh, setHealthRefresh] = React.useState(0);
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
  const [tickets, setTickets] = React.useState<readonly TicketSummary[]>([]);
  const [listLoading, setListLoading] = React.useState(false);
  const [listError, setListError] = React.useState("");
  const previousCursors = React.useRef(new Map<string, string | null>());
  const previousCursor = cursor
    ? previousCursors.current.get(JSON.stringify([phase, cursor]))
    : undefined;
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<TicketView | null>(null);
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
    protocol: "ssh" | "rdp";
    hostKeyFingerprint: string | null;
    expiresAt: string;
  } | null>(null);
  const [reclaimConfirmed, setReclaimConfirmed] = React.useState(false);
  const [loginToken, setLoginToken] = React.useState("");
  const principalRef = React.useRef(principal);
  const sessionEpoch = React.useRef(0);
  principalRef.current = principal;
  const listRequest = React.useRef(0);
  const detailRequest = React.useRef(0);
  const writeLock = React.useRef(false);
  const accessTimer = React.useRef<number | undefined>(undefined);
  const mounted = React.useRef(true);

  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (accessTimer.current !== undefined)
        window.clearTimeout(accessTimer.current);
    };
  }, []);

  const waitForRelease = React.useCallback(
    (ticketId: string, epoch: number) =>
      client.tickets.waitUntilReleased(ticketId, {
        timeoutMilliseconds: 300_000,
        isCancelled: () => !mounted.current || epoch !== sessionEpoch.current,
      }),
    [client],
  );

  const clearSession = React.useCallback(() => {
    sessionEpoch.current += 1;
    principalRef.current = null;
    if (accessTimer.current !== undefined) {
      window.clearTimeout(accessTimer.current);
      accessTimer.current = undefined;
    }
    setPrincipal(null);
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
    setReclaimConfirmed(false);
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
    if (!tenantOnly) return;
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
  }, [client, healthRefresh]);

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
    setReclaimConfirmed(false);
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
    if (detail?.phase === "ready" && detail.lease?.state === "active") return;
    if (accessTimer.current !== undefined) {
      window.clearTimeout(accessTimer.current);
      accessTimer.current = undefined;
    }
    setGrant(null);
  }, [detail?.phase, detail?.lease?.state]);

  const completeCommand = (consumerId: string, key: string) => {
    forgetPrepared(consumerId, key);
    if (principalRef.current?.consumerId === consumerId)
      setCommands(readPrepared(consumerId));
  };
  const prepareCommand = (consumerId: string) => {
    const epoch = sessionEpoch.current;
    let key: string | undefined;
    return {
      onPrepared: async (command: PreparedTicketCommand): Promise<void> => {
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

  async function resumeCommand(item: ReturnType<typeof readPrepared>[number]) {
    if (!principal) return;
    const hint = preparedHint(item.command);
    const epoch = sessionEpoch.current;
    await runWrite(
      "恢复原请求中",
      async () => {
        // The SDK validates this untrusted sessionStorage value with the shared runtime schema.
        const command = item.command as PreparedTicketCommand;
        const result = await client.tickets.resume(command);
        if (
          (hint.kind === "release" || hint.kind === "cancel") &&
          hint.ticketId
        )
          await waitForRelease(hint.ticketId, epoch);
        return result;
      },
      () => {
        if (hint.idempotencyKey)
          completeCommand(principal.consumerId, hint.idempotencyKey);
        setNotice("原准备请求已恢复并取得服务端结果。");
        navigate(workspaceHref("tickets", hint.ticketId ?? null));
        if (hint.ticketId) void refreshDetail(hint.ticketId);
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
    ticket?.phase === "ready" && lease?.state === "active"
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
  const canClaim =
    canOperate &&
    ticket?.phase === "ready" &&
    lease?.state === "active" &&
    !lease.claimedAt &&
    !ticket.renewalPending;
  const canRenew =
    canOperate &&
    ticket?.phase === "ready" &&
    lease?.state === "active" &&
    !!lease.claimedAt &&
    !ticket.renewalPending;
  const canAccess =
    canOperate &&
    ticket?.phase === "ready" &&
    ticket.acceptedRequest.access.protocol !== "none" &&
    lease?.state === "active" &&
    !!lease.claimedAt;
  const canCancel =
    canRequestTermination &&
    !!ticket &&
    !["releasing", "released"].includes(ticket.phase);
  const canRelease =
    canRequestTermination &&
    ticket?.phase === "ready" &&
    lease?.state === "active";
  const pendingFor = (kind: PreparedTicketCommand["kind"], ticketId?: string) =>
    commands.some((item) => {
      const hint = preparedHint(item.command);
      return hint.kind === kind && (!ticketId || hint.ticketId === ticketId);
    });

  const viewTitle = !principal
    ? "连接计算资源控制台"
    : view === "acquire"
      ? "申请环境"
      : tenantOnly
        ? "我的 Ticket"
        : activePage === "tickets"
          ? "Ticket"
          : "环境工作台";
  const nextStep = !ticket
    ? ""
    : ticket.cleanupStatus === "blocked"
      ? "回收受阻，容量仍被占用。查看下方原因并联系管理员查实。"
      : ticket.phase === "queued"
        ? "正在等待匹配与容量；可查看阻断原因，或取消申请。"
        : ticket.renewalPending
          ? "续租提案仍在裁决；原租期截止仍有效。等待原提案裁决后刷新详情。"
          : ticket.phase === "reserved" || ticket.phase === "provisioning"
            ? "资源已预留，正在准备环境。准备完成后才能接用。"
            : ticket.phase === "ready" && !lease?.claimedAt
              ? "环境已就绪，请在首次接用截止前接用。"
              : ticket.phase === "ready"
                ? ticket.acceptedRequest.access.protocol === "none"
                  ? "环境已接用。可以续租，或保存数据后归还。"
                  : "环境已接用。可获取连接材料、续租，或保存数据后归还。"
                : ticket.phase === "releasing"
                  ? "正在查实回收。完成前仍占用容量，请等待确认。"
                  : "环境已释放。需要继续工作时，请重新申请环境。";

  return (
    <ConsoleShell
      active={activePage}
      {...(!tenantOnly ? { environmentHref: environmentHome } : {})}
      onNavigate={navigate}
      showNavigation={!!principal}
      {...(principal
        ? {
            account: `${principal.role} · ${principal.consumerId.slice(0, 8)}`,
            onLogout: () => void logout(),
          }
        : {})}
    >
      <main className="workbench">
        <header className="workbench-header">
          <h1 className="workbench-title">{viewTitle}</h1>
          {principal && activePage === "environments" ? (
            <nav className="workbench-subnav" aria-label="环境视图">
              <a
                href="/environments"
                aria-current={
                  view === "environments" && !route.managed ? "page" : undefined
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
                    aria-current={view === "topology" ? "page" : undefined}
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
        {fullAdmin && issuedCredential ? (
          <section className="panel">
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
        <HealthPanel
          health={health}
          error={healthError}
          onRetry={() => setHealthRefresh((n) => n + 1)}
        />
        {principal?.scopes.includes("events:read") ? (
          <EventUpdates
            key={`events:${principal.consumerId}`}
            client={client}
            onRefresh={() => {
              setRefreshRevision((value) => value + 1);
              if (view === "tickets") void refreshList();
              if (selectedId) void refreshDetail(selectedId);
            }}
          />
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
        {notice ? (
          <div className="notice" role="status">
            {notice}
          </div>
        ) : null}
        {error && error !== healthError && error !== listError ? (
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
            <RecoveryPanel
              commands={commands}
              busy={!!busy}
              onResume={(command) => void resumeCommand(command)}
            />
            {view === "landing" && legacyEnvironmentId ? (
              <LegacyEnvironmentLink
                client={client}
                environmentId={legacyEnvironmentId}
                consumerId={principal.consumerId}
                onResolved={followLegacyEnvironment}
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
            {view === "topology" ? (
              <TopologyWorkspace
                client={client}
                route={route}
                navigate={navigate}
                connected={!!health && !healthError}
                canWrite={fullAdmin && !!health && !healthError}
                refreshRevision={refreshRevision}
                onUnauthorized={safeError}
                nodeActions={(nodeId, onTopologyRefresh, topologyConnected) => (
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
                          {ticket.phase === "ready" && lease?.claimedAt
                            ? "使用中"
                            : phaseLabel(ticket.phase)}{" "}
                          <span className="version-tag">v{ticket.version}</span>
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
                      {ticket.readyAt ? (
                        <div>
                          <dt>环境就绪</dt>
                          <dd>{dateLabel(ticket.readyAt)}</dd>
                        </div>
                      ) : null}
                      {lease?.claimedAt ? (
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
                    <div className="next-step">
                      <b>下一步</b>
                      <p>{nextStep}</p>
                      {lease && ticket.phase === "ready" ? (
                        <p>
                          <strong>
                            {lease.claimedAt ? "当前到期" : "首次接用截止"}：
                            {dateLabel(
                              lease.claimedAt ? lease.expiresAt : lease.claimBy,
                            )}
                          </strong>
                        </p>
                      ) : null}
                    </div>
                    {tenantOnly ? (
                      <TicketEnvironmentSection
                        client={client}
                        ticketId={ticket.id}
                        environmentId={ticket.environmentId}
                        refreshRevision={refreshRevision}
                        onUnauthorized={safeError}
                      />
                    ) : null}
                    <details className="technical-details">
                      <summary>
                        {tenantOnly ? "资源与租约明细" : "资源、放置与租约明细"}
                      </summary>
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
                            {ticket.acceptedRequest.resources.request.cpuMillis}{" "}
                            / {ticket.acceptedRequest.resources.limit.cpuMillis}
                            m CPU ·{" "}
                            {ticket.acceptedRequest.resources.request.memoryMiB}{" "}
                            / {ticket.acceptedRequest.resources.limit.memoryMiB}{" "}
                            MiB 内存 ·{" "}
                            {
                              ticket.acceptedRequest.resources.request
                                .scratchMiB
                            }{" "}
                            /{" "}
                            {ticket.acceptedRequest.resources.limit.scratchMiB}{" "}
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
                    {ticket.renewalPending ? (
                      <div className="explain-box" role="status">
                        <b>续租待裁决 · 尚未延期</b>
                        <p>
                          候选 Lease 版本：v
                          {ticket.renewalPending.proposedLeaseVersion}
                        </p>
                        <p>
                          当前已确认截止：
                          {dateLabel(
                            ticket.renewalPending.lastConfirmedExpiresAt,
                          )}
                        </p>
                        <p>
                          候选截止（尚未生效）：
                          {dateLabel(ticket.renewalPending.proposedExpiresAt)}
                        </p>
                        <p>
                          最后确认期限仍以当前租约到期时间为准；服务端须在
                          {dateLabel(ticket.renewalPending.decisionDeadline)}
                          前完成裁决。
                        </p>
                      </div>
                    ) : null}
                    <div className="action-area">
                      <div className="action-buttons">
                        <button
                          className="primary-button"
                          disabled={
                            !canClaim ||
                            !!busy ||
                            pendingFor("renew", ticket.id)
                          }
                          onClick={() =>
                            void runWrite(
                              "首次接用中",
                              async () => {
                                const preparation = prepareCommand(
                                  principal.consumerId,
                                );
                                const result = await client.tickets.claim(
                                  ticket.id,
                                  {
                                    onPrepared: preparation.onPrepared,
                                  },
                                );
                                preparation.confirm();
                                return result;
                              },
                              () => {
                                setNotice(
                                  "首次接用已确认，租约截止时间已更新。",
                                );
                                void refreshDetail(ticket.id);
                              },
                            )
                          }
                        >
                          {busy === "首次接用中"
                            ? "确认中…"
                            : "首次接用 / Claim"}
                        </button>
                        <button
                          className="secondary-button"
                          disabled={
                            !canRenew ||
                            !!busy ||
                            pendingFor("renew", ticket.id)
                          }
                          onClick={() =>
                            void runWrite(
                              "续租确认中",
                              async () => {
                                const preparation = prepareCommand(
                                  principal.consumerId,
                                );
                                const result = await client.tickets.renew(
                                  ticket.id,
                                  {},
                                  {
                                    onPrepared: preparation.onPrepared,
                                  },
                                );
                                preparation.confirm();
                                return result;
                              },
                              () => {
                                setNotice("续租已确认，详情中的期限将更新。");
                                void refreshDetail(ticket.id);
                              },
                            )
                          }
                        >
                          手动续租
                        </button>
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
                                const value = await client.tickets.getAccess(
                                  ticket.id,
                                  {
                                    onPrepared: preparation.onPrepared,
                                  },
                                );
                                preparation.confirm();
                                return value;
                              },
                              (value) => {
                                if (
                                  accessSelection !== ticketSelection.current ||
                                  value.ticketId !==
                                    currentAccess.current?.ticketId ||
                                  value.leaseId !==
                                    currentAccess.current.leaseId ||
                                  value.generation !==
                                    currentAccess.current.generation
                                )
                                  return;
                                const auth = value.authentication;
                                const secret =
                                  auth.kind === "ephemeral_password"
                                    ? auth.password
                                    : auth.kind === "ssh_certificate"
                                      ? auth.certificate
                                      : auth.kind === "ephemeral_private_key"
                                        ? auth.privateKey
                                        : auth.kind === "client_public_key"
                                          ? auth.publicKeyFingerprint
                                          : "";
                                setGrant({
                                  ticketId: value.ticketId,
                                  leaseId: value.leaseId,
                                  generation: value.generation,
                                  host: value.access.host,
                                  port: value.access.port,
                                  username: value.access.username,
                                  secret,
                                  protocol: value.access.protocol,
                                  hostKeyFingerprint:
                                    value.access.hostKeyFingerprint,
                                  expiresAt: value.access.expiresAt,
                                });
                                if (accessTimer.current !== undefined)
                                  window.clearTimeout(accessTimer.current);
                                accessTimer.current = window.setTimeout(
                                  () => setGrant(null),
                                  60_000,
                                );
                                setNotice(
                                  health?.executionMode === "simulator"
                                    ? "访问材料仅在本页内存显示 60 秒；Simulator 不提供真实 SSH/RDP 连接能力。"
                                    : "访问材料仅在本页内存显示 60 秒，请及时妥善保存。",
                                );
                              },
                            )
                          }
                        >
                          获取接用材料
                        </button>
                        <button
                          className="danger-button"
                          disabled={
                            !canCancel ||
                            !!busy ||
                            pendingFor("cancel", ticket.id)
                          }
                          onClick={() => {
                            if (
                              window.confirm(
                                "取消此 Ticket？如环境已创建，服务端会进入必要的清理流程。",
                              )
                            )
                              void runWrite(
                                "取消处理中",
                                async () => {
                                  const preparation = prepareCommand(
                                    principal.consumerId,
                                  );
                                  const result = await client.tickets.cancel(
                                    ticket.id,
                                    {},
                                    {
                                      onPrepared: preparation.onPrepared,
                                    },
                                  );
                                  preparation.confirm();
                                  return result;
                                },
                                () => {
                                  setNotice(
                                    "取消请求已受理；请等待清理状态确认。",
                                  );
                                  void refreshDetail(ticket.id);
                                },
                              );
                          }}
                        >
                          取消 Ticket
                        </button>
                        {ticket.phase === "releasing" ? (
                          <button
                            className="secondary-button"
                            disabled={!!busy}
                            onClick={() =>
                              void runWrite(
                                "等待清理完成",
                                () =>
                                  waitForRelease(
                                    ticket.id,
                                    sessionEpoch.current,
                                  ),
                                () => {
                                  setNotice(
                                    "服务端已确认环境释放，临时资源清理完成。",
                                  );
                                  void refreshDetail(ticket.id);
                                },
                              )
                            }
                          >
                            等待回收完成
                          </button>
                        ) : null}
                      </div>
                      <div className="release-confirm">
                        <label className="check-row">
                          <input
                            type="checkbox"
                            checked={reclaimConfirmed}
                            onChange={(e) =>
                              setReclaimConfirmed(e.target.checked)
                            }
                          />
                          我已保存需要保留的数据，同意删除这个临时环境及未保存的数据
                        </label>
                        <button
                          className="danger-button"
                          disabled={
                            !canRelease ||
                            !reclaimConfirmed ||
                            !!busy ||
                            pendingFor("release", ticket.id)
                          }
                          onClick={() => {
                            const actionEpoch = sessionEpoch.current;
                            void runWrite(
                              "归还并等待回收",
                              async () => {
                                const preparation = prepareCommand(
                                  principal.consumerId,
                                );
                                await client.tickets.release(
                                  ticket.id,
                                  { reclaimable: true },
                                  {
                                    onPrepared: preparation.onPrepared,
                                  },
                                );
                                if (
                                  actionEpoch === sessionEpoch.current &&
                                  mounted.current
                                )
                                  setNotice(
                                    "归还已请求，环境正在回收；容量释放须等服务端确认。",
                                  );
                                const released = await waitForRelease(
                                  ticket.id,
                                  actionEpoch,
                                );
                                preparation.confirm();
                                return released;
                              },
                              () => {
                                setNotice(
                                  "服务端已确认环境释放，临时资源清理完成。",
                                );
                                void refreshDetail(ticket.id);
                                void refreshList();
                              },
                            );
                          }}
                        >
                          {busy === "归还并等待回收"
                            ? "等待回收确认…"
                            : "确认归还并删除临时环境"}
                        </button>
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
                          ) : (
                            <p>主机指纹：不适用于 RDP</p>
                          )}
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
