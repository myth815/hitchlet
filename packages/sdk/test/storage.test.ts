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
      .mockResolvedValue(Response.json(operation));
    const client = new HitchletClient("https://controller.test", { fetch });

    await expect(client.storage.operations.get(slotId)).resolves.toEqual(
      operation,
    );
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://controller.test/v1/storage/operations/" + slotId,
    );
  });

  it("reads a selected checkout slot and leaves a successful byte stream unread", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const streamed = new Response(bytes, {
      status: 206,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Range": "bytes 2-4/5",
        "X-Hitchlet-Storage-Metadata": JSON.stringify({
          path: "result.bin",
          length: 5,
        }),
      },
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          kind: "directory",
          items: [{ kind: "file", name: "result.bin" }],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(streamed);
    const client = new HitchletClient("https://controller.test", { fetch });
    const source = {
      resource: { kind: "checkout", checkoutId },
      slotKind: "workspace",
      slotId,
    } as const;

    await expect(
      client.storage.read({ ...source, path: "" }),
    ).resolves.toMatchObject({ kind: "directory" });
    const result = await client.storage.read({
      ...source,
      path: "result.bin",
      range: "bytes=2-4",
    });
    expect(result.kind).toBe("file");
    if (result.kind !== "file") throw new Error("Expected a file");
    expect(streamed.bodyUsed).toBe(false);
    expect(
      new Uint8Array(await new Response(result.body).arrayBuffer()),
    ).toEqual(bytes);
    const [url, init] = fetch.mock.calls[1]!;
    expect(new URL(String(url)).searchParams.get("slotId")).toBe(slotId);
    expect(new URL(String(url)).searchParams.get("slotKind")).toBe("workspace");
    expect(new Headers(init?.headers).get("Range")).toBe("bytes=2-4");
  });

  it("streams a portable export and rejects multiple range intervals before sending", async () => {
    const streamed = new Response("tar", {
      headers: {
        "Content-Type": "application/x-tar",
        "X-Hitchlet-Storage-Metadata": JSON.stringify({
          mediaType: "application/x-tar",
          length: 3,
        }),
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(streamed);
    const client = new HitchletClient("https://controller.test", { fetch });
    const resource = { kind: "version", versionId } as const;

    await expect(
      client.storage.export(resource, { range: "bytes=0-1,2-3" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(fetch).not.toHaveBeenCalled();
    const result = await client.storage.export(resource);
    expect(streamed.bodyUsed).toBe(false);
    expect(await new Response(result.body).text()).toBe("tar");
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
});
