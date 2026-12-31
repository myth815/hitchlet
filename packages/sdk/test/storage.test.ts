import { describe, expect, it, vi } from "vitest";
import { HitchletClient } from "../src/index.js";

const checkoutId = "00000000-0000-4000-8000-000000000071";
const slotId = "00000000-0000-4000-8000-000000000072";
const versionId = "00000000-0000-4000-8000-000000000073";
const stopPointId = "00000000-0000-4000-8000-000000000074";
const timestamp = "2026-12-31T00:00:00.000Z";

const checkout = {
  checkoutId,
  stopPointId,
  savedAt: timestamp,
  systemVersionId: versionId,
  workspaces: [],
};

describe("Storage SDK", () => {
  it("checks the exact checkout identity and strips implementation-only fields", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ ...checkout, nativePath: "/private/test-only" }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...checkout, checkoutId: versionId }),
      );
    const client = new HitchletClient("https://controller.test", { fetch });

    await expect(client.storage.checkouts.get(checkoutId)).resolves.toEqual(
      checkout,
    );
    await expect(
      client.storage.checkouts.get(checkoutId),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("lists authorized versions with the immutable kind and slot filters", async () => {
    const workspace = {
      kind: "workspace",
      name: "Source",
      slotId,
      versionId,
      createdAt: timestamp,
      parentVersionIds: [],
      logicalBytes: 0,
    };
    const response = { items: [workspace], nextCursor: null };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(response));
    const client = new HitchletClient("https://controller.test", { fetch });
    await expect(
      client.storage.versions.list({ kind: "workspace", slotId }),
    ).resolves.toEqual(response);
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.pathname).toBe("/v1/storage/versions");
    expect(url.searchParams.get("kind")).toBe("workspace");
    expect(url.searchParams.get("slotId")).toBe(slotId);
  });

  it("queries the original operation without treating partial storage as a checkout", async () => {
    const operation = {
      id: slotId,
      kind: "save",
      state: "partial",
      reason: "workspace_result_unknown",
      updatedAt: timestamp,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(operation))
      .mockResolvedValueOnce(Response.json(null));
    const client = new HitchletClient("https://controller.test", { fetch });

    await expect(client.storage.operations.get(slotId)).resolves.toEqual(
      operation,
    );
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://controller.test/v1/storage/operations/" + slotId,
    );
    await expect(
      client.storage.operations.saveReceipt(slotId),
    ).resolves.toBeNull();
  });

  it("reads a selected checkout slot and leaves a successful byte stream unread", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const streamed = new Response(bytes, {
      status: 206,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": 'attachment; filename="result.bin"',
        "Accept-Ranges": "bytes",
        "Content-Length": "3",
        "Content-Range": "bytes 2-4/5",
      },
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          kind: "directory",
          items: [{ kind: "file", name: "result.bin", sizeBytes: 5 }],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(streamed);
    const client = new HitchletClient("https://controller.test", { fetch });
    const source = {
      resource: { kind: "checkout", checkoutId },
      slot: { kind: "workspace", slotId },
    } as const;

    await expect(
      client.storage.read({ ...source, kind: "directory" }),
    ).resolves.toMatchObject({
      kind: "directory",
      items: [{ kind: "file", name: "result.bin", sizeBytes: 5 }],
    });
    const result = await client.storage.read({
      ...source,
      kind: "file",
      path: "result.bin",
      range: { start: 2, endInclusive: 4 },
    });
    expect(result.kind).toBe("file");
    if (result.kind !== "file") throw new Error("Expected a file");
    expect(result.metadata).toEqual({
      fileName: "result.bin",
      contentType: "application/octet-stream",
      acceptRanges: true,
      contentLength: 3,
      contentRange: { start: 2, endInclusive: 4, totalBytes: 5 },
    });
    expect(streamed.bodyUsed).toBe(false);
    expect(
      new Uint8Array(await new Response(result.body).arrayBuffer()),
    ).toEqual(bytes);
    expect(
      new URL(String(fetch.mock.calls[0]?.[0])).searchParams.has("path"),
    ).toBe(false);
    const [url, init] = fetch.mock.calls[1]!;
    expect(new URL(String(url)).searchParams.get("slotId")).toBe(slotId);
    expect(new URL(String(url)).searchParams.get("slotKind")).toBe("workspace");
    expect(new URL(String(url)).searchParams.get("kind")).toBe("file");
    expect(new Headers(init?.headers).get("Range")).toBe("bytes=2-4");
  });

  it("serializes a suffix range and streams a portable export with its supplied name", async () => {
    const streamed = new Response("tar", {
      status: 206,
      headers: {
        "Content-Type": "application/x-tar",
        "X-Hitchlet-Storage-Representation": "raw-disks",
        "Content-Disposition":
          "attachment; filename=export.tar; filename*=UTF-8''%E7%95%99%E5%AD%98.tar",
        "Content-Range": "bytes 97-99/100",
        "Content-Length": "3",
        "Accept-Ranges": "bytes",
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(streamed);
    const client = new HitchletClient("https://controller.test", { fetch });
    const resource = { kind: "version", versionId } as const;

    const result = await client.storage.export(resource, {
      range: { suffixLength: 3 },
    });
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Range")).toBe(
      "bytes=-3",
    );
    expect(result.metadata.fileName).toBe("留存.tar");
    expect(result.metadata.representation).toBe("raw-disks");
    expect(streamed.bodyUsed).toBe(false);
    expect(await new Response(result.body).text()).toBe("tar");
  });

  it("rejects ambiguous archive representation and cancels invalid streamed response", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const streamed = new Response(body, {
      headers: {
        "Content-Type": "application/x-tar",
        "Content-Disposition": "attachment; filename=archive.tar",
        "Accept-Ranges": "none",
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(streamed);
    const client = new HitchletClient("https://controller.test", { fetch });
    await expect(
      client.storage.export({ kind: "version", versionId }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await Promise.resolve();
    expect(canceled).toBe(true);
  });

  it("derives a reference to the same resource, retries the original operation, and releases the selected owner reference", async () => {
    const resource = { kind: "checkout", checkoutId } as const;
    const referenceId = versionId;
    const operation = {
      id: slotId,
      kind: "archive",
      state: "pending",
      updatedAt: timestamp,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({ referenceId, resource, createdAt: timestamp }),
      )
      .mockResolvedValueOnce(Response.json(operation))
      .mockResolvedValueOnce(Response.json({ ...operation, kind: "release" }));
    const client = new HitchletClient("https://controller.test", {
      fetch,
      auth: { kind: "cookie", csrfToken: "test-csrf" },
    });
    await expect(
      client.storage.derive(resource, { idempotencyKey: "derive-key" }),
    ).resolves.toMatchObject({ resource });
    await expect(
      client.storage.operations.retry(slotId, { idempotencyKey: "retry-key" }),
    ).resolves.toEqual(operation);
    await expect(
      client.storage.references.release(referenceId, {
        idempotencyKey: "release-key",
      }),
    ).resolves.toMatchObject({ kind: "release" });

    expect(
      fetch.mock.calls.map(([url, init]) => {
        const headers = new Headers(init?.headers);
        return [
          new URL(String(url)).pathname,
          init?.method,
          headers.get("Idempotency-Key"),
          headers.get("X-CSRF-Token"),
        ];
      }),
    ).toEqual([
      [
        `/v1/storage/checkouts/${checkoutId}/derive`,
        "POST",
        "derive-key",
        "test-csrf",
      ],
      [
        `/v1/storage/operations/${slotId}/retry`,
        "POST",
        "retry-key",
        "test-csrf",
      ],
      [
        `/v1/storage/references/${referenceId}`,
        "DELETE",
        "release-key",
        "test-csrf",
      ],
    ]);
  });

  it("lists references with an optional resource filter", async () => {
    const resource = { kind: "checkout", checkoutId } as const;
    const page = {
      items: [{ referenceId: versionId, resource, createdAt: timestamp }],
      nextCursor: null,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(page))
      .mockResolvedValueOnce(Response.json(page));
    const client = new HitchletClient("https://controller.test", { fetch });

    await expect(client.storage.references.list()).resolves.toEqual(page);
    await expect(client.storage.references.list({ resource })).resolves.toEqual(
      page,
    );
    const first = new URL(String(fetch.mock.calls[0]?.[0]));
    const second = new URL(String(fetch.mock.calls[1]?.[0]));
    expect(first.searchParams.has("checkoutId")).toBe(false);
    expect(second.searchParams.get("checkoutId")).toBe(checkoutId);
    expect(second.searchParams.has("versionId")).toBe(false);
  });

  it("rejects a response from the wrong operation kind for archive and release", async () => {
    const operation = { id: slotId, state: "pending", updatedAt: timestamp };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...operation, kind: "release" }))
      .mockResolvedValueOnce(Response.json({ ...operation, kind: "archive" }));
    const client = new HitchletClient("https://controller.test", { fetch });

    await expect(
      client.storage.archive(
        { kind: "checkout", checkoutId },
        {
          idempotencyKey: "archive-key",
        },
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    await expect(
      client.storage.references.release(versionId, {
        idempotencyKey: "release-key",
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
});
