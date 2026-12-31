import React from "react";
import {
  ComputeClientError,
  type CheckoutView,
  type HitchletClient,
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
  const [file, setFile] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const open = (requestedPath: string, cursor?: string) => {
    const query = { path: requestedPath, ...(cursor ? { cursor } : {}) };
    return resource.kind === "version"
      ? client.read({ resource, ...query })
      : slotId
        ? client.read({ resource, slotKind: "workspace", slotId, ...query })
        : client.read({ resource, slotKind: "system", ...query });
  };
  function clear() {
    setFile(false);
    setDirectory(undefined);
  }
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
        clear();
      if (!(failure instanceof DOMException && failure.name === "AbortError"))
        setError("暂时无法读取或下载此内容，请检查授权后重试。");
    } finally {
      setBusy(false);
    }
  }
  function read(requestedPath: string, cursor?: string) {
    void run(async () => {
      clear();
      const result = await open(requestedPath, cursor);
      if (result.kind === "directory") setDirectory(result);
      else {
        await result.body.cancel();
        setFile(true);
      }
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
            read(path);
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
                    clear();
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
                  clear();
                }}
              />
            </label>
            <button type="submit">读取</button>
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
                      setPath(next);
                      read(next);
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
                onClick={() => read(path, directory.nextCursor ?? undefined)}
              >
                下一页
              </button>
            ) : null}
          </>
        ) : null}
        {file ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await saveDownload(
                  path.split("/").at(-1) || "hitchlet-file",
                  async () => {
                    const result = await open(path);
                    if (result.kind !== "file")
                      throw new Error("The resource is a directory.");
                    return result.body;
                  },
                );
              })
            }
          >
            下载文件
          </button>
        ) : null}
      </details>
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
