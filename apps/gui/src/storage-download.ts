import type { HitchletClient } from "@hitchlet/sdk";

type Download = Awaited<ReturnType<HitchletClient["storage"]["export"]>>;
type Handle = { createWritable(): Promise<WritableStream<Uint8Array>> };
type DownloadEnvironment = {
  pick?: (name: string) => Promise<Handle>;
  saveBlob: (name: string, blob: Blob) => void;
};
type FilePickerWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<Handle>;
};

/** This is a browser-memory fallback limit, not a Storage or SDK size limit. */
export const browserDownloadFallbackBytes = 32 * 1024 * 1024;
export class StorageDownloadError extends Error {
  constructor(
    readonly reason:
      | "browser_streaming_required"
      | "local_write_failed"
      | "transfer_failed",
    cause?: unknown,
  ) {
    super(reason, { cause });
  }
}
const cancelled = (failure: unknown) =>
  failure instanceof Error && failure.name === "AbortError";

function browserEnvironment(): DownloadEnvironment {
  const win = window as FilePickerWindow;
  return {
    ...(typeof win.showSaveFilePicker === "function" && {
      pick: (name: string) => win.showSaveFilePicker!({ suggestedName: name }),
    }),
    saveBlob(name, blob) {
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      try {
        link.href = url;
        link.download = name;
        link.click();
      } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    },
  };
}

async function boundedBlob(download: Download): Promise<Blob> {
  const { metadata, body } = download;
  if (
    metadata.contentLength !== undefined &&
    metadata.contentLength > browserDownloadFallbackBytes
  ) {
    await body.cancel().catch(() => {});
    throw new StorageDownloadError("browser_streaming_required");
  }
  const reader = body.getReader();
  const chunks: BlobPart[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      if (result.value.byteLength > browserDownloadFallbackBytes - bytes)
        throw new StorageDownloadError("browser_streaming_required");
      bytes += result.value.byteLength;
      // Copy only the visible bytes, not a potentially larger shared backing buffer.
      chunks.push(new Uint8Array(result.value));
    }
    if (
      metadata.contentLength !== undefined &&
      bytes !== metadata.contentLength
    )
      throw new Error("Storage download ended before its declared length.");
    return new Blob(chunks, { type: metadata.contentType });
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Start the authenticated read only once a local streaming sink is available.
 * A failed sink must cancel the source; the server uses it to release the read pin.
 */
export async function saveStorageDownload(
  name: string,
  download: () => Promise<Download>,
  environment: DownloadEnvironment = browserEnvironment(),
): Promise<Download["metadata"]> {
  if (!environment.pick) {
    const result = await download();
    const blob = await boundedBlob(result);
    try {
      environment.saveBlob(result.metadata.fileName, blob);
    } catch (error) {
      throw new StorageDownloadError("local_write_failed", error);
    }
    return result.metadata;
  }
  let sink: WritableStream<Uint8Array>;
  try {
    const handle = await environment.pick(name);
    sink = await handle.createWritable();
  } catch (error) {
    if (cancelled(error)) throw error;
    throw new StorageDownloadError("local_write_failed", error);
  }
  let result: Download;
  try {
    result = await download();
  } catch (error) {
    await sink.abort(error).catch(() => {});
    throw error;
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  try {
    reader = result.body.getReader();
    writer = sink.getWriter();
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (
        !Number.isSafeInteger(bytes) ||
        (result.metadata.contentLength !== undefined &&
          bytes > result.metadata.contentLength)
      )
        throw new StorageDownloadError("transfer_failed");
      try {
        await writer.write(chunk.value);
      } catch (error) {
        throw new StorageDownloadError("local_write_failed", error);
      }
    }
    if (
      result.metadata.contentLength !== undefined &&
      bytes !== result.metadata.contentLength
    )
      throw new StorageDownloadError("transfer_failed");
    try {
      await writer.close();
    } catch (error) {
      throw new StorageDownloadError("local_write_failed", error);
    }
  } catch (error) {
    if (reader) await reader.cancel(error).catch(() => {});
    else if (!result.body.locked)
      await result.body.cancel(error).catch(() => {});
    if (writer) await writer.abort(error).catch(() => {});
    else if (!sink.locked) await sink.abort(error).catch(() => {});
    if (cancelled(error) || error instanceof StorageDownloadError) throw error;
    throw new StorageDownloadError("transfer_failed", error);
  } finally {
    reader?.releaseLock();
    writer?.releaseLock();
  }
  return result.metadata;
}

export function storageDownloadErrorMessage(error: StorageDownloadError) {
  return error.reason === "browser_streaming_required"
    ? "当前浏览器不能直接写入磁盘，兼容下载最多支持 32 MiB。更大的文件请在 HTTPS 或本机环境使用支持文件保存的桌面 Chrome / Edge，或通过 SDK 流式下载。"
    : error.reason === "transfer_failed"
      ? "下载传输未完成，未保存完整文件。请检查连接后重试。"
      : "无法完成本地保存。请检查保存位置、浏览器权限或可用磁盘空间后重试。";
}
