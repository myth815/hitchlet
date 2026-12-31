import React from "react";
import {
  ComputeClientError,
  type CheckoutView,
  type HitchletClient,
  type StorageDiskSlot,
  type StorageResourceRef,
} from "@hitchlet/sdk";
import {
  saveStorageDownload,
  StorageDownloadError,
  storageDownloadErrorMessage,
} from "./storage-download.js";

type Client = HitchletClient["storage"];
type Directory = Extract<
  Awaited<ReturnType<Client["read"]>>,
  { kind: "directory" }
>;
export function StorageFiles({
  client,
  resource,
  checkout,
  onUnauthorized,
  exportOnly = false,
}: {
  client: Client;
  resource: StorageResourceRef;
  checkout?: CheckoutView;
  exportOnly?: boolean;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const [slotId, setSlotId] = React.useState("");
  const [path, setPath] = React.useState("");
  const [directory, setDirectory] = React.useState<Directory>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [pageFailed, setPageFailed] = React.useState(false);
  const [exportResult, setExportResult] = React.useState("");
  const slot: StorageDiskSlot = slotId
    ? { kind: "workspace", slotId }
    : { kind: "system" };
  const source =
    resource.kind === "version" ? { resource } : { resource, slot };
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      if (failure instanceof ComputeClientError && failure.statusCode === 401)
        onUnauthorized(failure);
      if (
        failure instanceof ComputeClientError &&
        [401, 403, 404].includes(failure.statusCode ?? 0)
      )
        setDirectory(undefined);
      if (failure instanceof Error && failure.name === "AbortError") return;
      if (failure instanceof StorageDownloadError)
        setError(storageDownloadErrorMessage(failure));
      else if (
        failure instanceof ComputeClientError &&
        failure.statusCode === 422
      )
        setError("当前存储类型不支持此读取或导出方式，无需重新授权。");
      else if (
        failure instanceof ComputeClientError &&
        [401, 403].includes(failure.statusCode ?? 0)
      )
        setError("当前无法访问此内容，请检查存储授权。");
      else if (
        failure instanceof ComputeClientError &&
        failure.statusCode === 404
      )
        setError("当前内容已不可用，请刷新存储资源。");
      else if (
        failure instanceof ComputeClientError &&
        failure.statusCode === 503
      )
        setError("存储内容尚未就绪，请稍后重试。");
      else setError("读取或下载未完成，请重试。");
    } finally {
      setBusy(false);
    }
  }
  function readDirectory(requestedPath: string, cursor?: string) {
    void run(async () => {
      if (!cursor) setDirectory(undefined);
      setPageFailed(false);
      try {
        const result = await client.read({
          kind: "directory",
          ...source,
          ...(requestedPath ? { path: requestedPath } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (result.kind !== "directory") {
          await result.body.cancel();
          throw new Error("Expected a directory listing.");
        }
        setDirectory((previous) =>
          cursor && previous
            ? { ...result, items: [...previous.items, ...result.items] }
            : result,
        );
      } catch (error) {
        if (cursor) setPageFailed(true);
        throw error;
      }
    });
  }

  function downloadFile(requestedPath: string) {
    void run(async () => {
      await saveStorageDownload(
        requestedPath.split("/").at(-1) || "hitchlet-file",
        async () => {
          const result = await client.read({
            kind: "file",
            ...source,
            path: requestedPath,
          });
          if (result.kind !== "file")
            throw new Error("Expected a file stream.");
          return result;
        },
      );
    });
  }

  return (
    <section className="workbench-section" aria-label="读取与导出">
      <button
        type="button"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            setExportResult("");
            const metadata = await saveStorageDownload(
              "hitchlet-storage.tar",
              () => client.export(resource),
            );
            const representations = {
              filesystem: "文件系统",
              "native-closure": "原生归档闭包",
              "raw-disks": "原始磁盘",
            };
            setExportResult(
              "已下载 " +
                metadata.fileName +
                (metadata.representation
                  ? " · " + representations[metadata.representation]
                  : ""),
            );
          })
        }
      >
        导出存档
      </button>
      {exportResult ? <p role="status">{exportResult}</p> : null}
      {!exportOnly ? (
        <details>
          <summary>读取文件</summary>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              readDirectory(path);
            }}
          >
            <fieldset disabled={busy}>
              {checkout ? (
                <label>
                  磁盘
                  <select
                    value={slotId}
                    onChange={(event) => {
                      setSlotId(event.target.value);
                      setPath("");
                      setDirectory(undefined);
                      setPageFailed(false);
                    }}
                  >
                    <option value="">系统盘</option>
                    {checkout.workspaces.map((slot) => (
                      <option key={slot.slotId} value={slot.slotId}>
                        {slot.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <label>
                盘内相对路径{" "}
                <input
                  value={path}
                  onChange={(event) => {
                    setPath(event.target.value);
                    setDirectory(undefined);
                    setPageFailed(false);
                  }}
                />
              </label>
              <button type="submit">读取目录</button>
              <button
                type="button"
                disabled={!path}
                onClick={() => downloadFile(path)}
              >
                下载文件
              </button>
            </fieldset>
          </form>
          {directory ? (
            <>
              <ul>
                {directory.items.map((entry) => (
                  <li key={entry.name}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        const next = path
                          ? path.replace(/\/$/u, "") + "/" + entry.name
                          : entry.name;
                        if (entry.kind === "directory") {
                          setPath(next);
                          readDirectory(next);
                        } else downloadFile(next);
                      }}
                    >
                      {entry.name}
                      {entry.kind === "directory" ? "/" : ""}
                    </button>
                  </li>
                ))}
              </ul>
              {directory.nextCursor ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    readDirectory(path, directory.nextCursor ?? undefined)
                  }
                >
                  {pageFailed ? "重试此页" : "下一页"}
                </button>
              ) : null}
            </>
          ) : null}
        </details>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
