import React from "react";
import {
  ComputeClientError,
  type HitchletClient,
  type StorageOperationView,
  type StorageResourceRef,
} from "@hitchlet/sdk";
import { dateLabel } from "./format.js";
import { useManagementRead } from "./ManagementUI.js";
import {
  forgetStorageWrite,
  pendingStorageWrites,
  prepareStorageWrite,
} from "./prepared.js";
import { workspaceHref, type Navigate } from "./workspace-route.js";

type Client = HitchletClient["storage"];
type StorageActionProps = {
  client: Client;
  consumerId: string;
  canWrite: boolean;
  onUnauthorized: (error: ComputeClientError) => void;
  onChanged: () => void;
};

function useStorageWrite(
  scope: string,
  onUnauthorized: StorageActionProps["onUnauthorized"],
  onChanged: () => void,
) {
  const [pending, setPending] = React.useState(() =>
    pendingStorageWrites(scope),
  );
  const [busy, setBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState("");
  const lock = React.useRef(false);
  const active = React.useRef(true);
  React.useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  async function run<Result>(
    action: string,
    submit: (key: string) => Promise<Result>,
    success?: (result: Result) => void,
  ) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setFeedback("");
    const replay = pending.includes(action);
    let key: string | undefined;
    try {
      key = prepareStorageWrite(scope, action);
      setPending(pendingStorageWrites(scope));
      const result = await submit(key);
      forgetStorageWrite(scope, action);
      if (!active.current) return;
      setPending(pendingStorageWrites(scope));
      setFeedback("已取得原操作结果。");
      onChanged();
      success?.(result);
    } catch (error) {
      if (
        !replay &&
        error instanceof ComputeClientError &&
        !error.retryable &&
        error.statusCode !== null &&
        error.statusCode >= 400 &&
        error.statusCode < 500
      )
        forgetStorageWrite(scope, action);
      if (!active.current) return;
      setPending(pendingStorageWrites(scope));
      if (key === undefined) {
        setFeedback("浏览器无法保存原命令。本次操作尚未发送。");
        return;
      }
      if (error instanceof ComputeClientError && error.statusCode === 401)
        onUnauthorized(error);
      if (
        error instanceof ComputeClientError &&
        [401, 403, 404].includes(error.statusCode ?? 0)
      ) {
        onChanged();
        setFeedback("当前无法执行此操作，请检查存储授权。");
      } else if (
        error instanceof ComputeClientError &&
        error.statusCode === 422
      ) {
        setFeedback("当前存储类型或状态不支持此操作，无需重新授权。");
      } else {
        setFeedback("操作结果待核实。重试会使用原请求。");
      }
    } finally {
      lock.current = false;
      if (active.current) setBusy(false);
    }
  }

  return { pending, busy, feedback, run };
}

export function StorageResourceActions({
  client,
  consumerId,
  canWrite,
  onUnauthorized,
  onChanged,
  navigate,
  resource,
  archive,
  canRead,
}: StorageActionProps & {
  navigate: Navigate;
  resource: StorageResourceRef;
  archive?: {
    available: boolean;
    operation: { id: string; state: StorageOperationView["state"] } | null;
  };
  canRead: boolean;
}) {
  const resourceId =
    resource.kind === "version" ? resource.versionId : resource.checkoutId;
  const { kind } = resource;
  const [cursor, setCursor] = React.useState<string>();
  const refs = useManagementRead(
    React.useCallback(async () => {
      const page = cursor ? { cursor } : {};
      return canRead
        ? client.references.list(
            kind === "version"
              ? { ...page, resource: { kind, versionId: resourceId } }
              : { ...page, resource: { kind, checkoutId: resourceId } },
          )
        : null;
    }, [client, canRead, kind, resourceId, cursor]),
  );
  React.useEffect(() => {
    if (
      refs.failure instanceof ComputeClientError &&
      refs.failure.statusCode === 401
    )
      onUnauthorized(refs.failure);
  }, [refs.failure, onUnauthorized]);
  const write = useStorageWrite(
    `${consumerId}.${kind}.${resourceId}`,
    onUnauthorized,
    () => {
      void refs.refresh();
      onChanged();
    },
  );
  const releasePrefix = "release.";
  const activeRefs = new Map(
    refs.data?.items.map((reference) => [reference.referenceId, reference]) ??
      [],
  );
  const pendingReleases = write.pending.flatMap((action) =>
    action.startsWith(releasePrefix)
      ? [action.slice(releasePrefix.length)]
      : [],
  );
  const releaseIds = new Set([...activeRefs.keys(), ...pendingReleases]);
  function openOperation(operation: StorageOperationView) {
    navigate(workspaceHref("storage", null, { operationId: operation.id }));
  }
  if (!canRead && !pendingReleases.length) return null;
  return (
    <section className="workbench-section" aria-label="存储引用与归档">
      {canRead && canWrite ? (
        <div className="workbench-actions">
          <button
            type="button"
            disabled={write.busy}
            onClick={() =>
              void write.run("derive", (idempotencyKey) =>
                client.derive(resource, { idempotencyKey }),
              )
            }
          >
            {write.pending.includes("derive") ? "恢复派生引用" : "派生引用"}
          </button>
          {!archive?.operation &&
          (archive?.available || write.pending.includes("archive")) ? (
            <button
              type="button"
              disabled={write.busy}
              onClick={() =>
                void write.run(
                  "archive",
                  (idempotencyKey) =>
                    client.archive(resource, { idempotencyKey }),
                  openOperation,
                )
              }
            >
              {write.pending.includes("archive") ? "恢复原归档操作" : "归档"}
            </button>
          ) : null}
        </div>
      ) : null}
      {canRead && archive?.operation ? (
        <button
          type="button"
          className="secondary-button"
          onClick={() =>
            navigate(
              workspaceHref("storage", null, {
                operationId: archive.operation!.id,
              }),
            )
          }
        >
          {archive.operation.state === "completed"
            ? "查看归档结果"
            : "查看原归档进度"}
        </button>
      ) : null}
      {canRead && archive?.available === false ? (
        <p className="muted">当前未配置可用的归档服务。原归档记录仍可查看。</p>
      ) : canRead && !archive ? (
        <p className="muted">归档能力尚未确认，请刷新详情。</p>
      ) : null}
      {refs.error ? <p role="alert">暂时无法读取当前引用。</p> : null}
      {releaseIds.size ? (
        <>
          <h3>我的引用</h3>
          <ul>
            {[...releaseIds].map((id) => {
              const reference = activeRefs.get(id);
              const action = releasePrefix + id;
              const replay = write.pending.includes(action);
              return (
                <li key={id}>
                  {reference ? dateLabel(reference.createdAt) : "待核实的引用"}{" "}
                  {canWrite ? (
                    <button
                      type="button"
                      disabled={write.busy}
                      onClick={() => {
                        if (replay || window.confirm("确认释放此引用？"))
                          void write.run(
                            action,
                            (idempotencyKey) =>
                              client.references.release(id, { idempotencyKey }),
                            openOperation,
                          );
                      }}
                    >
                      {replay ? "恢复释放引用" : "释放此引用"}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      {cursor ? (
        <button type="button" onClick={() => setCursor(undefined)}>
          引用第一页
        </button>
      ) : null}
      {refs.data?.nextCursor ? (
        <button
          type="button"
          onClick={() => setCursor(refs.data?.nextCursor ?? undefined)}
        >
          更多引用
        </button>
      ) : null}
      {write.feedback ? <p role="status">{write.feedback}</p> : null}
    </section>
  );
}

export function StorageOperationRetry({
  client,
  consumerId,
  canWrite,
  onUnauthorized,
  onChanged,
  operation,
}: StorageActionProps & { operation: StorageOperationView }) {
  const write = useStorageWrite(
    `${consumerId}.operation.${operation.id}`,
    onUnauthorized,
    onChanged,
  );
  const replay = write.pending.includes("retry");
  const failed = operation.state === "failed";
  const retryable = ["partial", "unknown"].includes(operation.state);
  if (!canWrite || (!failed && !retryable && !replay && !write.feedback))
    return null;
  return (
    <>
      {failed ? (
        <p role="status">此操作已失败，需要先核对失败原因，当前不可重试。</p>
      ) : null}
      {!failed && (retryable || replay) ? (
        <button
          type="button"
          className="secondary-button"
          disabled={write.busy}
          onClick={() =>
            void write.run("retry", (idempotencyKey) =>
              client.operations.retry(operation.id, { idempotencyKey }),
            )
          }
        >
          {replay ? "恢复原重试" : "重试此操作"}
        </button>
      ) : null}
      {!failed && write.feedback ? <p role="status">{write.feedback}</p> : null}
    </>
  );
}
