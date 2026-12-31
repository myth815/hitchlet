import { TicketNetwork } from "./ProjectNetwork.js";
import React from "react";
import {
  ComputeClientError,
  type AccessGrant,
  type AcquireRequest,
  type AuthenticatedPrincipal,
  type ConsumerTicketSummary,
  type ConsumerTicketView,
  type HitchletClient,
} from "@hitchlet/sdk";
import { errorText } from "./browser-session.js";
import {
  cleanupLabel,
  consumerTicketLabel,
  dateLabel,
  phaseLabel,
  reasonLabel,
  terminalLabel,
} from "./format.js";
import { TicketListPanel } from "./Panels.js";
import { TicketEnvironmentSection } from "./Environments.js";
import {
  TicketReturnStorage,
  TicketStorageSummary,
  type TicketReturnIntent,
} from "./TicketStorage.js";
import {
  decodePrepared,
  forgetPrepared,
  readPrepared,
  savePrepared,
  type BrowserTicketCommand,
} from "./prepared.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
  type WorkspaceRoute,
} from "./workspace-route.js";

export type TicketWorkspaceHealth = Awaited<
  ReturnType<HitchletClient["health"]>
>;

export interface TicketWorkspaceOptions {
  readonly client: HitchletClient;
  readonly principal: AuthenticatedPrincipal | null;
  readonly route: WorkspaceRoute;
  readonly view: string;
  readonly navigate: Navigate;
  readonly replaceRoute: Navigate;
  readonly acquireHref: string;
  readonly sessionEpoch: { readonly current: number };
  readonly principalRef: {
    readonly current: AuthenticatedPrincipal | null;
  };
  readonly health: TicketWorkspaceHealth | null;
  readonly healthError: string;
  readonly tenantOnly: boolean;
  readonly refreshRevision: number;
  readonly safeError: (error: unknown) => void;
  readonly captureError: (error: unknown) => void;
  readonly setNotice: (value: string) => void;
  readonly setError: (value: string) => void;
  readonly onRefreshRevision: () => void;
}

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

/**
 * Owns the tenant Ticket workspace state, polling, prepared commands and
 * write handlers previously embedded in App.
 * @param options - Authenticated session, navigation and shared feedback.
 * @returns Controller consumed by the Ticket view, recovery panel and acquire form.
 */
export function useTicketWorkspace({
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
  onRefreshRevision,
}: TicketWorkspaceOptions) {
  const [tickets, setTickets] = React.useState<
    readonly ConsumerTicketSummary[]
  >([]);
  const [listLoading, setListLoading] = React.useState(false);
  const [listError, setListError] = React.useState("");
  const previousCursors = React.useRef(new Map<string, string | null>());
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
  const listRequest = React.useRef(0);
  const detailRequest = React.useRef(0);
  const writeLock = React.useRef(false);
  const accessTimer = React.useRef<number | undefined>(undefined);

  const renderEpoch = sessionEpoch.current;
  const selectedId =
    view === "tickets" && route.page === "tickets" ? route.id : null;
  const ticketSelection = React.useRef({ id: selectedId });
  if (ticketSelection.current.id !== selectedId)
    ticketSelection.current = { id: selectedId };
  const { phase, cursor } = route;
  const previousCursor = cursor
    ? previousCursors.current.get(JSON.stringify([phase, cursor]))
    : undefined;
  const listScope = view === "tickets" ? JSON.stringify([phase, cursor]) : null;
  const activeListScope = React.useRef(listScope);
  activeListScope.current = listScope;
  const simulator = health?.executionMode === "simulator";

  React.useEffect(() => {
    return () => {
      if (accessTimer.current !== undefined)
        window.clearTimeout(accessTimer.current);
    };
  }, []);

  const resetWorkspace = React.useCallback(() => {
    if (accessTimer.current !== undefined) {
      window.clearTimeout(accessTimer.current);
      accessTimer.current = undefined;
    }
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
    setBusy("");
    writeLock.current = false;
  }, []);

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
  }, [client, principal, cursor, phase, captureError, listScope, sessionEpoch]);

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
  }, [principal, client, safeError, sessionEpoch]);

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
    [client, captureError, sessionEpoch],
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
      simulator
        ? "访问材料仅在本页内存显示 60 秒。Simulator 没有可连接的远程端点。"
        : "访问材料仅在本页内存显示 60 秒，请及时妥善保存。",
    );
    return true;
  }

  async function getAccess(target: ConsumerTicketView): Promise<void> {
    if (!principal) return;
    await runWrite(
      "获取访问材料中",
      async () => {
        const preparation = prepareCommand(principal.consumerId);
        const value = await client.ticketCapabilities.getAccess(target.id, {
          onPrepared: preparation.onPrepared,
        });
        preparation.confirm();
        return value;
      },
      (value) => showAccessGrant(value, accessSelection),
    );
  }

  function hideGrant(): void {
    if (accessTimer.current !== undefined)
      window.clearTimeout(accessTimer.current);
    setGrant(null);
  }

  async function end(
    target: ConsumerTicketView,
    intent: TicketReturnIntent = {},
  ): Promise<void> {
    if (!canRequestTermination || target.id !== ticket?.id || !principal)
      return;
    const message =
      intent.retention?.mode === "discard"
        ? "丢弃本次磁盘更改并归还环境？"
        : intent.retention
          ? "按选定范围保存并归还环境？"
          : target.status === "ready"
            ? "确认已保存所需数据并归还环境？Hitchlet 将回收临时资源。"
            : "撤回这张 Ticket 的申请？";
    if (!window.confirm(message)) return;
    await runWrite(
      "结束申请中",
      async () => {
        const preparation = prepareCommand(principal.consumerId);
        const current = await client.tickets.end(target.id, {
          ...intent,
          onPrepared: preparation.onPrepared,
        });
        preparation.confirm();
        return current;
      },
      (current) => {
        if (ticketSelection.current.id === current.id) setDetail(current);
        setNotice(
          current.storage?.receiptId
            ? "已受理归还。保存进度可在回执中查看。"
            : current.status === "closing"
              ? "已受理，环境正在回收。"
              : "Ticket 已结束。",
        );
        void refreshDetail(target.id);
        void refreshList();
      },
    );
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
    if (!hasTicketWrite) {
      setError("当前身份没有恢复原命令所需的 Ticket 写权限。");
      return;
    }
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
        const { desiredState: _, ...intent } = command.request;
        const current = await client.tickets.end(command.ticketId, {
          ...intent,
          ...options,
        });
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
  const hasTicketWrite =
    !!principal &&
    principal.role !== "viewer" &&
    principal.scopes.includes("tickets:write");
  const canOperate =
    hasTicketWrite && !healthError && health?.recoveryState === "ready";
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

  const goToPhase = (next: string) => {
    navigate(workspaceHref("tickets", selectedId, { phase: next }));
  };
  const goPreviousPage = () => {
    navigate(
      workspaceHref("tickets", selectedId, {
        phase,
        cursor: previousCursor ?? null,
      }),
    );
  };
  const goNextPage = () => {
    if (!nextCursor) return;
    previousCursors.current.set(JSON.stringify([phase, nextCursor]), cursor);
    navigate(
      workspaceHref("tickets", selectedId, {
        phase,
        cursor: nextCursor,
      }),
    );
  };
  const selectTicket = (id: string) =>
    navigate(workspaceHref("tickets", id, { phase, cursor }));
  const openAcquire = () => navigate(acquireHref);
  const refreshTicketDetail = (id: string) => {
    void refreshDetail(id);
    if (tenantOnly) onRefreshRevision();
  };
  const refreshWorkspace = () => {
    onRefreshRevision();
    if (view === "tickets") void refreshList();
    if (selectedId) void refreshDetail(selectedId);
  };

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

  return {
    client,
    navigate,
    tenantOnly,
    refreshRevision,
    simulator,
    safeError,
    tickets,
    listLoading,
    listError,
    phase,
    cursor,
    previousCursor,
    nextCursor,
    selectedId,
    detailError,
    ticket,
    lease,
    busy,
    commands,
    grant,
    hasTicketWrite,
    canOperate,
    canAccess,
    canEnd,
    pendingFor,
    nextStep,
    images,
    refreshList,
    refreshDetail,
    refreshWorkspace,
    refreshTicketDetail,
    goToPhase,
    goPreviousPage,
    goNextPage,
    selectTicket,
    openAcquire,
    acquire,
    end,
    getAccess,
    hideGrant,
    resumeCommand,
    resetWorkspace,
  };
}

export type TicketWorkspaceController = ReturnType<typeof useTicketWorkspace>;

/** Renders the direct replacement for the old App Ticket view. */
export function TicketWorkspace({
  workspace,
}: {
  readonly workspace: TicketWorkspaceController;
}) {
  const {
    client,
    navigate,
    tenantOnly,
    refreshRevision,
    safeError,
    tickets,
    listLoading,
    listError,
    phase,
    cursor,
    previousCursor,
    nextCursor,
    selectedId,
    detailError,
    ticket,
    lease,
    busy,
    grant,
    canAccess,
    canEnd,
    pendingFor,
    nextStep,
    simulator,
  } = workspace;
  return (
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
        onRefresh={() => void workspace.refreshList()}
        onPhase={workspace.goToPhase}
        onPrevious={workspace.goPreviousPage}
        onNext={workspace.goNextPage}
        onSelect={workspace.selectTicket}
        onAcquire={workspace.openAcquire}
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
                  <span className="version-tag">v{ticket.version}</span>
                ) : null}
              </h2>
            </div>
            <button
              className="quiet-button"
              onClick={() => workspace.refreshTicketDetail(ticket.id)}
            >
              刷新详情 ↻
            </button>
          </div>
          <div className="ticket-id">{ticket.id}</div>
          {ticket.acceptedRequest.managedNetwork &&
          (ticket.status === "ready" || ticket.status === "pending") ? (
            <TicketNetwork
              key={ticket.id}
              client={client}
              networkId={ticket.acceptedRequest.managedNetwork.networkId}
            />
          ) : null}
          {!tenantOnly ? (
            <div className="workbench-actions">
              {ticket.environmentId ? (
                <a
                  className="workbench-link"
                  href={workspaceHref("environments", ticket.environmentId, {
                    show: ticket.phase === "released" ? "all" : null,
                  })}
                  onClick={(event) => followWorkspaceLink(event, navigate)}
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
                  aria-current={ticket.phase === step ? "step" : undefined}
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
              canAccess={canAccess && canEnd}
              client={client}
              ticketId={ticket.id}
              environmentId={
                ticket.status === "pending" ? null : ticket.environmentId
              }
              refreshRevision={refreshRevision}
              onUnauthorized={safeError}
            />
          ) : null}
          {ticket.storage ? (
            <TicketStorageSummary
              storage={ticket.storage}
              navigate={navigate}
            />
          ) : null}
          {!tenantOnly ? (
            <details className="technical-details">
              <summary>资源、放置与租约明细</summary>
              {ticket.networkMode === "trusted_nat" ? (
                <p>
                  受信任 NAT：可访问网络资源，不提供强网络隔离，不实施 Profile
                  来源、出口或 IPv6 限制。
                </p>
              ) : ticket.networkMode === "isolated_vm" ? (
                <p>Softnet 强隔离：按冻结网络 Profile 实施来源和出口限制。</p>
              ) : null}
              <div className="detail-grid">
                <div>
                  <small>镜像版本</small>
                  <b>{ticket.acceptedRequest.image.versionId}</b>
                </div>
                <div>
                  <small>资源合同 · request / limit</small>
                  <b>
                    {ticket.acceptedRequest.resources.request.cpuMillis} /{" "}
                    {ticket.acceptedRequest.resources.limit.cpuMillis}m CPU ·{" "}
                    {ticket.acceptedRequest.resources.request.memoryMiB} /{" "}
                    {ticket.acceptedRequest.resources.limit.memoryMiB} MiB 内存
                    · {ticket.acceptedRequest.resources.request.scratchMiB} /{" "}
                    {ticket.acceptedRequest.resources.limit.scratchMiB} MiB
                    临时盘
                  </b>
                  <span>
                    {ticket.acceptedRequest.resources.scratchEnforcement ===
                    "required"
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
                    {lease?.claimedAt ? dateLabel(lease.claimedAt) : "尚未接用"}
                  </span>
                </div>
                <div>
                  <small>首次接用截止</small>
                  <b>{dateLabel(lease?.claimBy ?? null)}</b>
                </div>
                <div>
                  <small>当前到期 / 总寿命截止</small>
                  <b>{dateLabel(lease?.expiresAt ?? null)}</b>
                  <span>续租上限：{dateLabel(lease?.renewUntil ?? null)}</span>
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
                  {ticket.scheduling.reasonCodes.map(reasonLabel).join("、")}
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
                终止原因：{terminalLabel(ticket.terminalReason)} · 清理：
                {cleanupLabel(ticket.cleanupStatus)}
                {ticket.releasedAt ? `（${dateLabel(ticket.releasedAt)}）` : ""}
              </p>
            </div>
          ) : null}
          <div className="action-area">
            <div className="action-buttons">
              <button
                className="secondary-button"
                disabled={
                  !canAccess || !!busy || pendingFor("access", ticket.id)
                }
                onClick={() => void workspace.getAccess(ticket)}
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
                  onClick={(event) => followWorkspaceLink(event, navigate)}
                >
                  网页远程
                </a>
              ) : null}
              {canEnd && ticket.status === "ready" && ticket.storage ? (
                <TicketReturnStorage
                  key={ticket.id}
                  storage={ticket.storage}
                  disabled={!!busy || pendingFor("end", ticket.id)}
                  onEnd={(intent) => void workspace.end(ticket, intent)}
                />
              ) : canEnd ? (
                <button
                  className="danger-button"
                  disabled={!!busy || pendingFor("end", ticket.id)}
                  onClick={() => void workspace.end(ticket)}
                >
                  {ticket.status === "ready" ? "归还环境" : "撤回申请"}
                </button>
              ) : null}
            </div>
            {grant ? (
              <div className="access-card">
                <b>短期访问材料 · {grant.protocol}</b>
                <p>
                  {grant.protocol} {grant.username}@{grant.host}:{grant.port}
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
                  有效至 {dateLabel(grant.expiresAt)} · 请妥善复制，关闭详情或
                  60 秒后自动隐藏。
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
                <button className="quiet-button" onClick={workspace.hideGrant}>
                  隐藏
                </button>
                <p className="muted">
                  {simulator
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
  );
}
