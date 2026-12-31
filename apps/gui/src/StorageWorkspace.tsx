import React from "react";
import {
  ComputeClientError,
  type HitchletClient,
  type PreparedStorageCommand,
} from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";
import {
  forgetPreparedStorage,
  readPreparedStorage,
  savePreparedStorage,
} from "./prepared.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
  type WorkspaceRoute,
} from "./workspace-route.js";

type StorageClient = HitchletClient["storage"];
type Checkout = Awaited<ReturnType<StorageClient["get"]>>;
type Receipt = Awaited<ReturnType<StorageClient["receipt"]>>;
type Operation = Awaited<ReturnType<StorageClient["retry"]>>;
type WriteIntent = PreparedStorageCommand extends infer Command
  ? Command extends PreparedStorageCommand
    ? Omit<Command, "idempotencyKey">
    : never
  : never;

const availabilityLabels: Record<Checkout["availability"], string> = {
  local: "本地可恢复",
  archived: "可从归档恢复",
  unavailable: "暂不可恢复",
};
const archiveLabels: Record<Checkout["archive"], string> = {
  not_requested: "未归档",
  pending: "归档中",
  complete: "已归档",
  failed: "归档失败",
  unknown: "归档状态待核实",
};
const receiptLabels: Record<Receipt["status"], string> = {
  pending: "保存中",
  complete: "保存完成",
  partial: "部分保存",
  failed: "保存失败",
  unknown: "保存状态待核实",
};
const slotLabels: Record<Receipt["slots"][number]["status"], string> = {
  pending: "保存中",
  saved: "已保存",
  discarded: "已丢弃",
  failed: "保存失败",
  unknown: "状态待核实",
};
const operationLabels: Record<Operation["status"], string> = {
  pending: "操作已受理",
  complete: "操作已完成",
  partial: "操作部分完成",
  failed: "操作失败",
  unknown: "操作状态待核实",
};

function storageError(error: unknown): string {
  if (error instanceof ComputeClientError) {
    if (error.statusCode === 401) return "会话已过期，请重新登录。";
    if (error.statusCode === 403 || error.statusCode === 404)
      return "当前无法访问此存储，请检查授权或刷新列表。";
    if (
      error.code === "NETWORK_RESULT_UNKNOWN" &&
      error.recovery.idempotencyKey
    )
      return "结果待核实。可恢复原存储操作。";
  }
  return "存储操作暂不可用，请刷新后重试。";
}

function accessDenied(error: unknown): error is ComputeClientError {
  return (
    error instanceof ComputeClientError &&
    [401, 403, 404].includes(error.statusCode ?? 0)
  );
}

function continueHref(acquireHref: string, checkoutId: string) {
  const url = new URL(acquireHref, window.location.origin);
  url.searchParams.set("checkoutId", checkoutId);
  return url.pathname + url.search;
}

function composeHref(acquireHref: string) {
  const url = new URL(acquireHref, window.location.origin);
  url.searchParams.set("storage", "compose");
  return url.pathname + url.search;
}

function StorageLink({
  href,
  navigate,
  children,
}: {
  href: string;
  navigate: Navigate;
  children: React.ReactNode;
}) {
  return (
    <a
      className="workbench-link"
      href={href}
      onClick={(event) => followWorkspaceLink(event, navigate)}
    >
      {children}
    </a>
  );
}

export function StorageWorkspace({
  client,
  consumerId,
  canApply,
  canWrite,
  route,
  navigate,
  acquireHref,
  revision,
  onUnauthorized,
}: {
  client: StorageClient;
  consumerId: string;
  canApply: boolean;
  canWrite: boolean;
  route: WorkspaceRoute;
  navigate: Navigate;
  acquireHref: string;
  revision: number;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const { id, receiptId, cursor } = route;
  const list = useManagementRead(
    React.useCallback(
      () => client.list(cursor ? { cursor } : {}),
      [client, cursor],
    ),
  );
  const detail = useManagementRead(
    React.useCallback(
      async () => (id && !receiptId ? client.get(id) : null),
      [client, id, receiptId],
    ),
  );
  const receipt = useManagementRead(
    React.useCallback(
      async () => (receiptId ? client.receipt(receiptId) : null),
      [client, receiptId],
    ),
  );
  const [commands, setCommands] = React.useState(() =>
    readPreparedStorage(consumerId),
  );
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState<{
    targetId: string;
    result?: Operation;
    error?: string;
  }>();
  const writeLock = React.useRef(false);
  const active = React.useRef(true);
  React.useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  React.useEffect(() => {
    if (revision > 0) {
      void list.refresh();
      void detail.refresh();
      void receipt.refresh();
    }
  }, [revision, list.refresh, detail.refresh, receipt.refresh]);
  React.useEffect(() => {
    for (const failure of [list.failure, detail.failure, receipt.failure]) {
      if (failure instanceof ComputeClientError && failure.statusCode === 401)
        onUnauthorized(failure);
    }
  }, [list.failure, detail.failure, receipt.failure, onUnauthorized]);
  React.useEffect(() => {
    if (accessDenied(detail.failure) || accessDenied(receipt.failure))
      void list.refresh();
  }, [detail.failure, receipt.failure, list.refresh]);
  const checkout = detail.data;
  const savedReceipt = receipt.data;
  const target = receiptId ?? id;
  const pending = commands.find(({ targetId }) => targetId === target);
  const currentFeedback = feedback?.targetId === target ? feedback : undefined;

  function canRun(intent: WriteIntent, replay = false): boolean {
    if (!canWrite) return false;
    if (intent.kind === "retry")
      return (
        savedReceipt?.receiptId === intent.targetId &&
        (replay || savedReceipt.retryable)
      );
    if (
      intent.kind === "release" &&
      replay &&
      detail.failure instanceof ComputeClientError &&
      detail.failure.statusCode === 404
    )
      return id === intent.targetId;
    return (
      checkout?.checkoutId === intent.targetId &&
      (replay || checkout.actions.includes(intent.kind))
    );
  }

  async function run(intent: WriteIntent, originalKey?: string) {
    if (writeLock.current || !canRun(intent, originalKey !== undefined)) return;
    const command = {
      ...intent,
      idempotencyKey: originalKey ?? crypto.randomUUID(),
    };
    const { targetId, idempotencyKey } = command;
    const options = { idempotencyKey };
    writeLock.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      savePreparedStorage(consumerId, command);
      setCommands(readPreparedStorage(consumerId));
      let result: Operation;
      switch (command.kind) {
        case "export":
          result = await client.export(targetId, command.request, options);
          break;
        case "derive":
          result = await client.derive(targetId, command.request, options);
          break;
        case "archive":
          result = await client.archive(targetId, options);
          break;
        case "retry":
          result = await client.retry(targetId, options);
          break;
        case "release":
          result = await client.release(targetId, options);
          break;
      }
      forgetPreparedStorage(consumerId, idempotencyKey);
      if (active.current) {
        setCommands(readPreparedStorage(consumerId));
        setFeedback({ targetId, result });
        void list.refresh();
        void detail.refresh();
        void receipt.refresh();
      }
    } catch (error) {
      if (
        error instanceof ComputeClientError &&
        (error.code === "INVALID_REQUEST" ||
          (!originalKey &&
            !error.retryable &&
            error.statusCode !== null &&
            error.statusCode >= 400 &&
            error.statusCode < 500))
      ) {
        forgetPreparedStorage(consumerId, idempotencyKey);
        if (active.current) setCommands(readPreparedStorage(consumerId));
      }
      if (!active.current) return;
      if (accessDenied(error)) {
        if (error.statusCode === 401) onUnauthorized(error);
        if (targetId === id) detail.acceptSnapshot(null);
        if (targetId === receiptId) receipt.acceptSnapshot(null);
        void list.refresh();
        void detail.refresh();
        void receipt.refresh();
      }
      setFeedback({ targetId, error: storageError(error) });
    } finally {
      writeLock.current = false;
      if (active.current) setBusy(false);
    }
  }

  return (
    <div className="workbench-grid">
      <section className="workbench-list" aria-label="保存点列表">
        <div className="section-title-row">
          <h2>保存点</h2>
          <button
            type="button"
            className="secondary-button"
            onClick={() => void list.refresh()}
          >
            刷新列表 ↻
          </button>
        </div>
        {list.error ? <p role="alert">{storageError(list.failure)}</p> : null}
        {list.data?.items.length === 0 ? (
          <p className="muted">还没有保存的环境。</p>
        ) : null}
        {!list.data && !list.error ? (
          <p role="status">正在读取保存点…</p>
        ) : null}
        <div className="ticket-list">
          {list.data?.items.map((entry) => (
            <a
              className="workbench-record"
              key={entry.checkoutId}
              aria-current={id === entry.checkoutId ? "page" : undefined}
              href={workspaceHref("storage", entry.checkoutId, { cursor })}
              onClick={(event) => followWorkspaceLink(event, navigate)}
            >
              <strong>{entry.name}</strong>
              <small>
                {availabilityLabels[entry.availability]} ·{" "}
                {dateLabel(entry.createdAt)}
              </small>
            </a>
          ))}
        </div>
        <div className="workbench-actions">
          {cursor ? (
            <StorageLink
              href={workspaceHref("storage", id, { receiptId })}
              navigate={navigate}
            >
              返回第一页
            </StorageLink>
          ) : null}
          {list.data?.nextCursor ? (
            <StorageLink
              href={workspaceHref("storage", id, {
                cursor: list.data.nextCursor,
                receiptId,
              })}
              navigate={navigate}
            >
              下一页
            </StorageLink>
          ) : null}
        </div>
        {list.data?.versions?.length ? (
          <section className="workbench-section" aria-label="单独保存的磁盘">
            <h3>单独保存的磁盘</h3>
            <ul>
              {list.data.versions.map((version) => (
                <li key={version.versionId}>
                  {version.kind === "system" ? "系统盘" : "工作盘"} ·{" "}
                  {version.name} · {availabilityLabels[version.availability]}
                </li>
              ))}
            </ul>
            {canApply ? (
              <StorageLink href={composeHref(acquireHref)} navigate={navigate}>
                组合已保存的磁盘
              </StorageLink>
            ) : null}
          </section>
        ) : null}
        {commands.length ? (
          <div className="workbench-section">
            <h3>待恢复的存储操作</h3>
            <ul>
              {commands.map((command) => (
                <li key={command.idempotencyKey}>
                  <StorageLink
                    href={
                      command.kind === "retry"
                        ? workspaceHref("storage", null, {
                            receiptId: command.targetId,
                          })
                        : workspaceHref("storage", command.targetId)
                    }
                    navigate={navigate}
                  >
                    {command.kind === "retry" ? "打开原回执" : "打开原保存点"}
                  </StorageLink>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
      <section
        className="workbench-detail"
        aria-label={receiptId ? "保存回执" : "保存点详情"}
      >
        <div className="section-title-row">
          <h2>{receiptId ? "保存回执" : (checkout?.name ?? "保存点详情")}</h2>
          {target ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() =>
                void (receiptId ? receipt.refresh() : detail.refresh())
              }
            >
              刷新详情 ↻
            </button>
          ) : null}
        </div>
        {receipt.error || detail.error ? (
          <p role="alert">{storageError(receipt.failure ?? detail.failure)}</p>
        ) : null}
        {checkout ? (
          <CheckoutDetails
            key={checkout.checkoutId}
            checkout={checkout}
            client={client}
            canApply={canApply}
            canWrite={canWrite}
            disabled={busy || !!pending}
            acquireHref={acquireHref}
            navigate={navigate}
            onUnauthorized={onUnauthorized}
            onWrite={(intent) => void run(intent)}
          />
        ) : null}
        {savedReceipt ? (
          <ReceiptDetails
            receipt={savedReceipt}
            acquireHref={acquireHref}
            canApply={canApply}
            navigate={navigate}
            canRetry={canWrite && !pending && !busy}
            onRetry={() =>
              void run({ kind: "retry", targetId: savedReceipt.receiptId })
            }
          />
        ) : null}
        {!checkout &&
        !savedReceipt &&
        !receipt.error &&
        !detail.error &&
        !currentFeedback ? (
          <p role="status">
            {target ? "正在读取详情…" : "选择一个保存点查看可恢复内容。"}
          </p>
        ) : null}
        {pending && canRun(pending, true) ? (
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={() => {
              const { idempotencyKey, ...intent } = pending;
              void run(intent, idempotencyKey);
            }}
          >
            恢复原存储操作
          </button>
        ) : null}
        {currentFeedback?.error ? (
          <p role="alert">{currentFeedback.error}</p>
        ) : null}
        {currentFeedback?.result &&
        ![detail.failure, receipt.failure].some(
          (error) =>
            error instanceof ComputeClientError &&
            [401, 403].includes(error.statusCode ?? 0),
        ) ? (
          <StorageOperationResult
            result={currentFeedback.result}
            navigate={navigate}
          />
        ) : null}
      </section>
    </div>
  );
}

function CheckoutDetails({
  checkout,
  client,
  canApply,
  canWrite,
  disabled,
  acquireHref,
  navigate,
  onUnauthorized,
  onWrite,
}: {
  checkout: Checkout;
  client: StorageClient;
  canApply: boolean;
  canWrite: boolean;
  disabled: boolean;
  acquireHref: string;
  navigate: Navigate;
  onUnauthorized: (error: ComputeClientError) => void;
  onWrite: (intent: WriteIntent) => void;
}) {
  const [name, setName] = React.useState("");
  const { checkoutId, actions } = checkout;
  return (
    <>
      <dl className="workbench-facts">
        <div>
          <dt>磁盘</dt>
          <dd>{availabilityLabels[checkout.availability]}</dd>
        </div>
        <div>
          <dt>快照</dt>
          <dd>
            {checkout.execution === "available" ? "有运行现场" : "磁盘保存点"}
          </dd>
        </div>
        <div>
          <dt>归档</dt>
          <dd>{archiveLabels[checkout.archive]}</dd>
        </div>
        <div>
          <dt>保存时间</dt>
          <dd>{dateLabel(checkout.createdAt)}</dd>
        </div>
      </dl>
      <section className="workbench-section" aria-label="可恢复的磁盘">
        <h3>可恢复范围</h3>
        <ul>
          <li>系统盘 · {checkout.system.name} · 含用户目录</li>
          {checkout.workspaces.map((slot) => (
            <li key={slot.slotId}>工作盘 · {slot.name}</li>
          ))}
        </ul>
        {canApply && actions.includes("resume") ? (
          <StorageLink
            href={continueHref(acquireHref, checkoutId)}
            navigate={navigate}
          >
            续开此环境
          </StorageLink>
        ) : null}
      </section>
      {actions.includes("read") ? (
        <StorageFiles
          checkout={checkout}
          client={client}
          onUnauthorized={onUnauthorized}
        />
      ) : null}
      {canWrite ? (
        <div className="workbench-section">
          <div className="workbench-actions">
            {actions.includes("archive") ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  onWrite({ kind: "archive", targetId: checkoutId })
                }
              >
                归档
              </button>
            ) : null}
            {actions.includes("export") ? (
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  onWrite({ kind: "export", targetId: checkoutId, request: {} })
                }
              >
                导出磁盘
              </button>
            ) : null}
            {actions.includes("release") ? (
              <button
                type="button"
                className="danger-button"
                disabled={disabled}
                onClick={() => {
                  if (window.confirm("确认释放此保存点？此保存点将不再可用。"))
                    onWrite({ kind: "release", targetId: checkoutId });
                }}
              >
                释放保存点
              </button>
            ) : null}
          </div>
          {actions.includes("derive") ? (
            <details>
              <summary>派生保存点</summary>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!disabled && name.trim())
                    onWrite({
                      kind: "derive",
                      targetId: checkoutId,
                      request: { name: name.trim() },
                    });
                }}
              >
                <label>
                  新保存点名称{" "}
                  <input
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                    maxLength={80}
                  />
                </label>
                <button type="submit" disabled={disabled}>
                  创建保存点
                </button>
              </form>
            </details>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function ReceiptDetails({
  receipt,
  navigate,
  acquireHref,
  canApply,
  canRetry,
  onRetry,
}: {
  receipt: Receipt;
  navigate: Navigate;
  acquireHref: string;
  canApply: boolean;
  canRetry: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      <p role="status">{receiptLabels[receipt.status]}</p>
      <StorageLink
        href={workspaceHref("tickets", receipt.ticketId)}
        navigate={navigate}
      >
        查看原 Ticket
      </StorageLink>
      <ul aria-label="保存结果">
        {receipt.slots.map((slot) => (
          <li key={slot.slotId}>
            {slot.kind === "system" ? "系统盘（含用户目录）" : slot.name} ·{" "}
            {slotLabels[slot.status]}
          </li>
        ))}
      </ul>
      <div className="workbench-actions">
        {receipt.checkoutId ? (
          <>
            <StorageLink
              href={workspaceHref("storage", receipt.checkoutId)}
              navigate={navigate}
            >
              查看保存点
            </StorageLink>
            {canApply ? (
              <StorageLink
                href={continueHref(acquireHref, receipt.checkoutId)}
                navigate={navigate}
              >
                续开此环境
              </StorageLink>
            ) : null}
          </>
        ) : canApply &&
          receipt.slots.some(({ status }) => status === "saved") ? (
          <StorageLink href={composeHref(acquireHref)} navigate={navigate}>
            组合已保存的磁盘
          </StorageLink>
        ) : null}
        {receipt.retryable && canRetry ? (
          <button type="button" className="secondary-button" onClick={onRetry}>
            重试保存操作
          </button>
        ) : null}
      </div>
    </>
  );
}

function StorageFiles({
  checkout,
  client,
  onUnauthorized,
}: {
  checkout: Checkout;
  client: StorageClient;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const [slotId, setSlotId] = React.useState(checkout.system.slotId);
  const [path, setPath] = React.useState("");
  const [query, setQuery] = React.useState<
    Parameters<StorageClient["read"]>[1] | null
  >(null);
  const files = useManagementRead(
    React.useCallback(
      async () => (query ? client.read(checkout.checkoutId, query) : null),
      [client, checkout.checkoutId, query],
    ),
  );
  React.useEffect(() => {
    if (
      files.failure instanceof ComputeClientError &&
      files.failure.statusCode === 401
    )
      onUnauthorized(files.failure);
  }, [files.failure, onUnauthorized]);
  return (
    <details className="workbench-section">
      <summary>读取文件</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setQuery({ slotId, ...(path.trim() ? { path: path.trim() } : {}) });
        }}
      >
        <label>
          磁盘{" "}
          <select
            value={slotId}
            onChange={(event) => {
              setSlotId(event.target.value);
              setPath("");
              setQuery(null);
            }}
          >
            {[checkout.system, ...checkout.workspaces].map((slot) => (
              <option key={slot.slotId} value={slot.slotId}>
                {slot.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          盘内相对路径{" "}
          <input
            value={path}
            onChange={(event) => setPath(event.target.value)}
          />
        </label>
        <button type="submit">读取</button>
      </form>
      {files.error ? <p role="alert">{storageError(files.failure)}</p> : null}
      {files.data?.entries.length ? (
        <ul>
          {files.data.entries.map((entry) => (
            <li key={entry.name}>
              {entry.name}
              {entry.kind === "directory" ? "/" : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {files.data?.content !== null && files.data?.content !== undefined ? (
        <pre>{files.data.content}</pre>
      ) : null}
    </details>
  );
}

function StorageOperationResult({
  result,
  navigate,
}: {
  result: Operation;
  navigate: Navigate;
}) {
  const download = result.downloadPath?.startsWith("/v1/storage/")
    ? new URL(result.downloadPath, window.location.origin)
    : null;
  return (
    <div role="status" className="workbench-section">
      <p>{operationLabels[result.status]}</p>
      {result.receiptId ? (
        <StorageLink
          href={workspaceHref("storage", null, { receiptId: result.receiptId })}
          navigate={navigate}
        >
          查看操作回执
        </StorageLink>
      ) : null}
      {result.checkoutId ? (
        <StorageLink
          href={workspaceHref("storage", result.checkoutId)}
          navigate={navigate}
        >
          查看结果保存点
        </StorageLink>
      ) : null}
      {download?.origin === window.location.origin &&
      download.pathname.startsWith("/v1/storage/") ? (
        <a href={download.pathname + download.search} download>
          下载导出文件
        </a>
      ) : null}
    </div>
  );
}
