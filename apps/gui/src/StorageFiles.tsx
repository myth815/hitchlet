import React from "react";
import {
  ComputeClientError,
  type CheckoutView,
  type HitchletClient,
  type StorageDiskSlot,
  type StorageResourceRef,
} from "@hitchlet/sdk";

type Client = HitchletClient["storage"];
type Directory = Extract<
  Awaited<ReturnType<Client["read"]>>,
  { kind: "directory" }
>;
type FilePickerWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName: string;
  }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;
};

async function saveDownload(
  name: string,
  download: () => Promise<ReadableStream<Uint8Array>>,
) {
  const handle = await (window as FilePickerWindow).showSaveFilePicker?.({
    suggestedName: name,
  });
  const body = await download();
  if (handle) {
    await body.pipeTo(await handle.createWritable());
    return;
  }
  const url = URL.createObjectURL(await new Response(body).blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function StorageFiles({
  client,
  resource,
  checkout,
  onUnauthorized,
}: {
  client: Client;
  resource: StorageResourceRef;
  checkout?: CheckoutView;
  onUnauthorized: (error: ComputeClientError) => void;
}) {
  const [slotId, setSlotId] = React.useState("");
  const [path, setPath] = React.useState("");
  const [directory, setDirectory] = React.useState<Directory>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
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
      if (!(failure instanceof DOMException && failure.name === "AbortError"))
        setError("暂时无法读取或下载此内容，请检查授权后重试。");
    } finally {
      setBusy(false);
    }
  }
  function readDirectory(requestedPath: string, cursor?: string) {
    void run(async () => {
      setDirectory(undefined);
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
      setDirectory(result);
    });
  }

  function downloadFile(requestedPath: string) {
    void run(async () => {
      await saveDownload(
        requestedPath.split("/").at(-1) || "hitchlet-file",
        async () => {
          const result = await client.read({
            kind: "file",
            ...source,
            path: requestedPath,
          });
          if (result.kind !== "file")
            throw new Error("Expected a file stream.");
          return result.body;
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
            await saveDownload(
              "hitchlet-storage.tar",
              async () => (await client.export(resource)).body,
            );
          })
        }
      >
        导出存档
      </button>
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
                下一页
              </button>
            ) : null}
          </>
        ) : null}
      </details>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
