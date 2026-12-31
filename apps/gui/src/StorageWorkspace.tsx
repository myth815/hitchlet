import React from "react";
import {
  ComputeClientError,
  type CheckoutView,
  type HitchletClient,
  type SaveReceipt,
  type StorageOperationView,
  type StorageResourceRef,
  type StorageVersionView,
} from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";
import { checkoutLabel } from "./StorageAcquisition.js";
import {
  StorageOperationRetry,
  StorageResourceActions,
} from "./StorageActions.js";
import { StorageFiles } from "./StorageFiles.js";
import {
  followWorkspaceLink,
  workspaceHref,
  type Navigate,
  type WorkspaceRoute,
} from "./workspace-route.js";

const operationLabels: Record<StorageOperationView["state"], string> = {
  pending: "等待处理",
  running: "处理中",
  completed: "已完成",
  partial: "部分完成",
  failed: "操作失败",
  unknown: "状态待核实",
};
const operationNames: Record<StorageOperationView["kind"], string> = {
  save: "保存",
  archive: "归档",
  release: "释放",
};
const operationTitles: Record<StorageOperationView["kind"], string> = {
  save: "保存回执",
  archive: "归档进度",
  release: "引用释放",
};
const volumeFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 1,
});

export function storageVolume(bytes: number) {
  return `${volumeFormat.format(bytes / 2 ** 30)} GiB`;
}

function storageError(error: unknown): string {
  if (error instanceof ComputeClientError) {
    if (error.statusCode === 401) return "会话已过期，请重新登录。";
    if (error.statusCode === 403 || error.statusCode === 404)
      return "当前无法访问此存储，请检查授权或刷新列表。";
  }
  return "存储暂不可用，请刷新后重试。";
}

function accessDenied(error: unknown): error is ComputeClientError {
  return (
    error instanceof ComputeClientError &&
    [401, 403, 404].includes(error.statusCode ?? 0)
  );
}

function acquisitionHref(acquireHref: string, checkoutId?: string) {
  const url = new URL(acquireHref, window.location.origin);
  if (checkoutId) url.searchParams.set("checkoutId", checkoutId);
  else url.searchParams.set("storage", "compose");
  return url.pathname + url.search;
}

export function StorageLink({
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

function versionHref(versionId: string) {
  return workspaceHref("storage", null, { versionId });
}

export function StorageWorkspace({
  client,
  consumerId,
  canApply,
  route,
  navigate,
  acquireHref,
  revision,
  onUnauthorized,
}: {
  client: HitchletClient["storage"];
  consumerId: string;
  canApply: boolean;
  route: WorkspaceRoute;
  navigate: Navigate;
  acquireHref: string;
  revision: number;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const { id, operationId, storageVersionId, cursor, storageVersionCursor } =
    route;
  const list = useManagementRead(
    React.useCallback(
      () => client.checkouts.list(cursor ? { cursor } : {}),
      [client, cursor],
    ),
  );
  const versions = useManagementRead(
    React.useCallback(
      () =>
        client.versions.list(
          storageVersionCursor ? { cursor: storageVersionCursor } : {},
        ),
      [client, storageVersionCursor],
    ),
  );
  const usage = useManagementRead(
    React.useCallback(() => client.usage(), [client]),
  );
  const detail = useManagementRead(
    React.useCallback(
      async () =>
        id && !operationId && !storageVersionId
          ? client.checkouts.get(id)
          : null,
      [client, id, operationId, storageVersionId],
    ),
  );
  const version = useManagementRead(
    React.useCallback(
      async () =>
        storageVersionId && !operationId
          ? client.versions.get(storageVersionId)
          : null,
      [client, operationId, storageVersionId],
    ),
  );
  const operation = useManagementRead(
    React.useCallback(
      async () => (operationId ? client.operations.get(operationId) : null),
      [client, operationId],
    ),
  );
  React.useEffect(() => {
    for (const failure of [
      list.failure,
      versions.failure,
      usage.failure,
      detail.failure,
      version.failure,
      operation.failure,
    ]) {
      if (failure instanceof ComputeClientError && failure.statusCode === 401) {
        onUnauthorized(failure);
        break;
      }
    }
  }, [
    list.failure,
    versions.failure,
    usage.failure,
    detail.failure,
    version.failure,
    operation.failure,
    onUnauthorized,
  ]);
  React.useEffect(() => {
    if (
      accessDenied(detail.failure) ||
      accessDenied(version.failure) ||
      accessDenied(operation.failure)
    ) {
      void list.refresh();
      void versions.refresh();
      void usage.refresh();
    }
  }, [
    detail.failure,
    version.failure,
    operation.failure,
    list.refresh,
    versions.refresh,
    usage.refresh,
  ]);
  const refresh = React.useCallback(() => {
    void list.refresh();
    void versions.refresh();
    void usage.refresh();
    void detail.refresh();
    void version.refresh();
    void operation.refresh();
  }, [
    list.refresh,
    versions.refresh,
    usage.refresh,
    detail.refresh,
    version.refresh,
    operation.refresh,
  ]);
  React.useEffect(() => {
    if (revision > 0) refresh();
  }, [revision, refresh]);

  const target = operationId ?? storageVersionId ?? id;
  const detailFailure = operation.failure ?? version.failure ?? detail.failure;
  const resource: StorageResourceRef | null = operationId
    ? null
    : storageVersionId
      ? { kind: "version", versionId: storageVersionId }
      : id
        ? { kind: "checkout", checkoutId: id }
        : null;
  const resourceVisible = !!(detail.data || version.data);
  const missing =
    detailFailure instanceof ComputeClientError &&
    detailFailure.statusCode === 404;
  const actionProps = {
    client,
    consumerId,
    canWrite: canApply,
    onUnauthorized,
    onChanged: refresh,
  };
  const title = operationId
    ? operation.data
      ? operationTitles[operation.data.kind]
      : "存储操作"
    : storageVersionId
      ? "磁盘版本"
      : "保存点详情";
  const filters = {
    operationId,
    versionId: storageVersionId,
    cursor,
    versionCursor: storageVersionCursor,
  };
  return (
    <div className="workbench-grid">
      <section className="workbench-list" aria-label="我的保存点和磁盘版本">
        <div className="section-title-row">
          <h2>保存点</h2>
          <button type="button" className="secondary-button" onClick={refresh}>
            刷新列表 ↻
          </button>
        </div>
        {usage.data ? (
          <p className="muted">
            已保留 {storageVolume(usage.data.retainedBytes)}
            {" · "}预留 {storageVolume(usage.data.reservedBytes)}
            {usage.data.limitBytes !== null
              ? " · 上限 " + storageVolume(usage.data.limitBytes)
              : ""}
          </p>
        ) : null}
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
              <strong>{checkoutLabel(entry)}</strong>
              {entry.workspaces.length ? (
                <small>
                  {entry.workspaces.map(({ name }) => name).join("、")}
                </small>
              ) : null}
            </a>
          ))}
        </div>
        <div className="workbench-actions">
          {cursor ? (
            <StorageLink
              href={workspaceHref("storage", id, { ...filters, cursor: null })}
              navigate={navigate}
            >
              保存点第一页
            </StorageLink>
          ) : null}
          {list.data?.nextCursor ? (
            <StorageLink
              href={workspaceHref("storage", id, {
                ...filters,
                cursor: list.data.nextCursor,
              })}
              navigate={navigate}
            >
              更多保存点
            </StorageLink>
          ) : null}
        </div>
        <section className="workbench-section" aria-label="磁盘版本">
          <h3>磁盘版本</h3>
          {versions.error ? (
            <p role="alert">{storageError(versions.failure)}</p>
          ) : null}
          {versions.data?.items.length === 0 ? (
            <p className="muted">还没有可选的磁盘版本。</p>
          ) : null}
          <div className="ticket-list">
            {versions.data?.items.map((entry) => (
              <a
                className="workbench-record"
                key={entry.versionId}
                aria-current={
                  storageVersionId === entry.versionId ? "page" : undefined
                }
                href={workspaceHref("storage", null, {
                  versionId: entry.versionId,
                  cursor,
                  versionCursor: storageVersionCursor,
                })}
                onClick={(event) => followWorkspaceLink(event, navigate)}
              >
                <strong>{versionName(entry)}</strong>
                <small>
                  {dateLabel(entry.createdAt)} ·{" "}
                  {storageVolume(entry.logicalBytes)}
                </small>
              </a>
            ))}
          </div>
          <div className="workbench-actions">
            {storageVersionCursor ? (
              <StorageLink
                href={workspaceHref("storage", id, {
                  ...filters,
                  versionCursor: null,
                })}
                navigate={navigate}
              >
                磁盘版本第一页
              </StorageLink>
            ) : null}
            {versions.data?.nextCursor ? (
              <StorageLink
                href={workspaceHref("storage", id, {
                  ...filters,
                  versionCursor: versions.data.nextCursor,
                })}
                navigate={navigate}
              >
                更多磁盘版本
              </StorageLink>
            ) : null}
            {canApply && versions.data?.items.length ? (
              <StorageLink
                href={acquisitionHref(acquireHref)}
                navigate={navigate}
              >
                组合已保存的磁盘
              </StorageLink>
            ) : null}
          </div>
        </section>
      </section>
      <section className="workbench-detail" aria-label={title}>
        <div className="section-title-row">
          <h2>{title}</h2>
          {target ? (
            <button
              type="button"
              className="quiet-button"
              onClick={() =>
                void (operationId
                  ? operation.refresh()
                  : storageVersionId
                    ? version.refresh()
                    : detail.refresh())
              }
            >
              刷新详情 ↻
            </button>
          ) : null}
        </div>
        {detailFailure ? (
          <p role="alert">{storageError(detailFailure)}</p>
        ) : null}
        {detail.data ? (
          <CheckoutDetails
            checkout={detail.data}
            canApply={canApply}
            acquireHref={acquireHref}
            navigate={navigate}
          />
        ) : null}
        {version.data ? (
          <VersionDetails version={version.data} navigate={navigate} />
        ) : null}
        {operation.data ? (
          <>
            <OperationDetails
              operation={operation.data}
              client={client}
              onUnauthorized={onUnauthorized}
              canApply={canApply}
              acquireHref={acquireHref}
              navigate={navigate}
            />
            <StorageOperationRetry
              key={operation.data.id}
              {...actionProps}
              operation={operation.data}
            />
          </>
        ) : null}
        {resource && resourceVisible ? (
          <StorageFiles
            key={`files:${resource.kind}:${target}`}
            client={client}
            resource={resource}
            {...(detail.data ? { checkout: detail.data } : {})}
            onUnauthorized={onUnauthorized}
          />
        ) : null}
        {resource && (resourceVisible || missing) ? (
          <StorageResourceActions
            key={`actions:${resource.kind}:${target}`}
            {...actionProps}
            resource={resource}
            canRead={resourceVisible}
            {...((detail.data?.archive ?? version.data?.archive)
              ? { archive: (detail.data?.archive ?? version.data?.archive)! }
              : {})}
            navigate={navigate}
          />
        ) : null}
        {!detail.data && !version.data && !operation.data && !detailFailure ? (
          <p role="status">
            {target ? "正在读取详情…" : "选择保存点或磁盘版本查看详情。"}
          </p>
        ) : null}
      </section>
    </div>
  );
}

function CheckoutDetails({
  checkout,
  canApply,
  acquireHref,
  navigate,
}: {
  checkout: CheckoutView;
  canApply: boolean;
  acquireHref: string;
  navigate: Navigate;
}) {
  return (
    <>
      <p>保存于 {dateLabel(checkout.savedAt)}</p>
      <section className="workbench-section" aria-label="可恢复范围">
        <h3>可恢复范围</h3>
        <ul>
          <li>
            <StorageLink
              href={versionHref(checkout.systemVersionId)}
              navigate={navigate}
            >
              系统盘 · 含用户目录
            </StorageLink>
          </li>
          {checkout.workspaces.map((slot) => (
            <li key={slot.slotId}>
              <StorageLink
                href={versionHref(slot.versionId)}
                navigate={navigate}
              >
                工作盘 · {slot.name}
              </StorageLink>
            </li>
          ))}
        </ul>
        {canApply ? (
          <StorageLink
            href={acquisitionHref(acquireHref, checkout.checkoutId)}
            navigate={navigate}
          >
            续开此环境
          </StorageLink>
        ) : null}
      </section>
    </>
  );
}

function versionName(version: StorageVersionView) {
  return version.kind === "system" ? "系统盘 · 含用户目录" : version.name;
}

function VersionDetails({
  version,
  navigate,
}: {
  version: StorageVersionView;
  navigate: Navigate;
}) {
  return (
    <>
      <h3>{versionName(version)}</h3>
      <dl className="workbench-facts">
        <div>
          <dt>保存时间</dt>
          <dd>{dateLabel(version.createdAt)}</dd>
        </div>
        <div>
          <dt>逻辑大小</dt>
          <dd>{storageVolume(version.logicalBytes)}</dd>
        </div>
      </dl>
      {version.parentVersionIds.length ? (
        <details>
          <summary>来源版本</summary>
          <ul>
            {version.parentVersionIds.map((parent) => (
              <li key={parent}>
                <StorageLink href={versionHref(parent)} navigate={navigate}>
                  {parent}
                </StorageLink>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

function OperationDetails({
  operation,
  client,
  onUnauthorized,
  canApply,
  acquireHref,
  navigate,
}: {
  operation: StorageOperationView;
  client: HitchletClient["storage"];
  onUnauthorized: (error: ComputeClientError) => void;
  canApply: boolean;
  acquireHref: string;
  navigate: Navigate;
}) {
  return (
    <>
      <p role="status">
        {operationNames[operation.kind]} · {operationLabels[operation.state]}
      </p>
      <p className="muted">更新于 {dateLabel(operation.updatedAt)}</p>
      {operation.kind === "archive" &&
      operation.archiveAvailable === false &&
      operation.state !== "completed" ? (
        <p>归档服务当前不可用，原操作仍保留。</p>
      ) : null}
      {operation.kind === "archive" && operation.resource ? (
        <>
          <StorageLink
            href={
              operation.resource.kind === "version"
                ? versionHref(operation.resource.versionId)
                : workspaceHref("storage", operation.resource.checkoutId)
            }
            navigate={navigate}
          >
            返回存储资源
          </StorageLink>
          {operation.state === "completed" ? (
            <StorageFiles
              key={operation.id}
              client={client}
              resource={operation.resource}
              onUnauthorized={onUnauthorized}
              exportOnly
            />
          ) : null}
        </>
      ) : null}
      {"reason" in operation && operation.kind === "save" ? (
        <p>可用结果仍以保存回执为准。</p>
      ) : null}
      {operation.kind === "save" && operation.state === "completed" ? (
        <ReceiptDetails
          receipt={operation.saveReceipt}
          canApply={canApply}
          acquireHref={acquireHref}
          navigate={navigate}
        />
      ) : null}
    </>
  );
}

function ReceiptDetails({
  receipt,
  canApply,
  acquireHref,
  navigate,
}: {
  receipt: SaveReceipt;
  canApply: boolean;
  acquireHref: string;
  navigate: Navigate;
}) {
  return (
    <>
      <h3>保存结果</h3>
      <ul>
        {receipt.system ? (
          <li>
            <StorageLink
              href={versionHref(receipt.system.versionId)}
              navigate={navigate}
            >
              系统盘 · 含用户目录 · 已保存
            </StorageLink>
          </li>
        ) : null}
        {receipt.workspaces.map(({ slotId, name, versionId }) => (
          <li key={slotId}>
            <StorageLink href={versionHref(versionId)} navigate={navigate}>
              {name} · 已保存
            </StorageLink>
          </li>
        ))}
      </ul>
      {receipt.kind === "checkout" ? (
        <>
          <p>
            {receipt.execution.state === "retained"
              ? "运行现场已保留"
              : receipt.execution.state === "unavailable"
                ? "运行现场不可用，可恢复磁盘"
                : "磁盘保存点"}
          </p>
          <div className="workbench-actions">
            <StorageLink
              href={workspaceHref("storage", receipt.checkoutId)}
              navigate={navigate}
            >
              查看保存点
            </StorageLink>
            {canApply ? (
              <StorageLink
                href={acquisitionHref(acquireHref, receipt.checkoutId)}
                navigate={navigate}
              >
                续开此环境
              </StorageLink>
            ) : null}
          </div>
        </>
      ) : canApply ? (
        <StorageLink href={acquisitionHref(acquireHref)} navigate={navigate}>
          组合已保存的磁盘
        </StorageLink>
      ) : null}
    </>
  );
}
