import { expect, it, vi } from "vitest";
import {
  browserDownloadFallbackBytes,
  saveStorageDownload,
  StorageDownloadError,
} from "./storage-download.js";

const metadata = {
  fileName: "sample.tar",
  contentType: "application/x-tar" as const,
  representation: "native-closure" as const,
  acceptRanges: false,
};
const environment = () => ({ saveBlob: vi.fn() });
it("opens the native writable before issuing an authenticated download", async () => {
  const issued = vi.fn(),
    abort = vi.fn();
  const sink = new WritableStream<Uint8Array>({ abort });
  const download = vi.fn(async () => {
    issued();
    throw Error("request rejected");
  });
  await expect(
    saveStorageDownload("sample", download, {
      ...environment(),
      pick: async () => ({ createWritable: async () => sink }),
    }),
  ).rejects.toThrow("request rejected");
  expect(issued).toHaveBeenCalledOnce();
  expect(abort).toHaveBeenCalledOnce();
});
it("never opens a read pin when createWritable fails", async () => {
  const download = vi.fn();
  await expect(
    saveStorageDownload("sample", download, {
      ...environment(),
      pick: async () => ({
        createWritable: async () => {
          throw Error("disk full");
        },
      }),
    }),
  ).rejects.toMatchObject({ reason: "local_write_failed" });
  expect(download).not.toHaveBeenCalled();
});
it("cancels an active source when the local writable rejects", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1]));
    },
    cancel,
  });
  const sink = new WritableStream<Uint8Array>({
    write() {
      throw Error("disk full");
    },
  });
  await expect(
    saveStorageDownload("sample", async () => ({ metadata, body }), {
      ...environment(),
      pick: async () => ({ createWritable: async () => sink }),
    }),
  ).rejects.toBeInstanceOf(StorageDownloadError);
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});
it("streams chunk order directly into a native sink with no Blob fallback", async () => {
  const env = environment(),
    writes: number[] = [];
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1, 2]));
      c.enqueue(new Uint8Array([3]));
      c.close();
    },
  });
  await saveStorageDownload("sample", async () => ({ metadata, body }), {
    ...env,
    pick: async () => ({
      createWritable: async () =>
        new WritableStream({
          write(c: Uint8Array) {
            writes.push(...c);
          },
        }),
    }),
  });
  expect(writes).toEqual([1, 2, 3]);
  expect(env.saveBlob).not.toHaveBeenCalled();
});
it("rejects a declared large download before buffering and cancels it", async () => {
  const env = environment(),
    cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  await expect(
    saveStorageDownload(
      "sample",
      async () => ({
        metadata: {
          ...metadata,
          contentLength: browserDownloadFallbackBytes + 1,
        },
        body,
      }),
      env,
    ),
  ).rejects.toMatchObject({ reason: "browser_streaming_required" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(env.saveBlob).not.toHaveBeenCalled();
});
it("also bounds unknown-size streams and cancels when the actual bytes exceed the limit", async () => {
  const env = environment(),
    cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(browserDownloadFallbackBytes + 1));
    },
    cancel,
  });
  await expect(
    saveStorageDownload("sample", async () => ({ metadata, body }), env),
  ).rejects.toMatchObject({ reason: "browser_streaming_required" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(env.saveBlob).not.toHaveBeenCalled();
});
it("keeps a small fallback byte-exact and rejects a truncated stream", async () => {
  const env = environment();
  const body = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.close();
      },
    });
  await saveStorageDownload(
    "sample",
    async () => ({ metadata: { ...metadata, contentLength: 3 }, body: body() }),
    env,
  );
  expect(env.saveBlob.mock.calls[0]![0]).toBe(metadata.fileName);
  const blob = env.saveBlob.mock.calls[0]![1] as Blob;
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  env.saveBlob.mockClear();
  await expect(
    saveStorageDownload(
      "sample",
      async () => ({
        metadata: { ...metadata, contentLength: 4 },
        body: body(),
      }),
      env,
    ),
  ).rejects.toThrow("declared length");
  expect(env.saveBlob).not.toHaveBeenCalled();
});

it("aborts the local file rather than committing when direct stream is truncated", async () => {
  const abort = vi.fn(),
    close = vi.fn(),
    body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        c.close();
      },
    });
  const sink = new WritableStream<Uint8Array>({ close, abort });
  await expect(
    saveStorageDownload(
      "sample",
      async () => ({ metadata: { ...metadata, contentLength: 2 }, body }),
      {
        ...environment(),
        pick: async () => ({ createWritable: async () => sink }),
      },
    ),
  ).rejects.toMatchObject({ reason: "transfer_failed" });
  expect(close).not.toHaveBeenCalled();
  expect(abort).toHaveBeenCalledOnce();
});
