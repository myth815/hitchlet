import { describe, expect, it, vi } from "vitest";
import { HitchletClient } from "../src/index.js";

const checkoutId = "00000000-0000-4000-8000-000000000071";
const slotId = "00000000-0000-4000-8000-000000000072";
const versionId = "00000000-0000-4000-8000-000000000073";

const checkout = {
  checkoutId,
  name: "Development",
  createdAt: "2026-12-31T00:00:00.000Z",
  system: { slotId, versionId, name: "Linux", os: "linux" },
  workspaces: [],
  availability: "local",
  archive: "pending",
  execution: "unavailable",
  actions: ["resume", "read", "archive"],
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

    await expect(client.storage.get(checkoutId)).resolves.toEqual(checkout);
    await expect(client.storage.get(checkoutId)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  it("rejects unsafe storage read requests before network access", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new HitchletClient("https://controller.test", { fetch });
    await expect(
      client.storage.read(checkoutId, { slotId, path: "../data" }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retries a write under the same Cookie CSRF token, key and body", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: "pending" }));
    const client = new HitchletClient("https://controller.test", {
      fetch,
      auth: { kind: "cookie", csrfToken: "test-csrf" },
    });
    await expect(
      client.storage.archive(checkoutId, {
        idempotencyKey: "archive-original",
      }),
    ).resolves.toEqual({ status: "pending" });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(String(url)).toBe(
        `https://controller.test/v1/storage/checkouts/${checkoutId}/archive`,
      );
      expect(init).toMatchObject({
        method: "POST",
        body: "{}",
        credentials: "include",
      });
      const headers = new Headers(init?.headers);
      expect(headers.get("Idempotency-Key")).toBe("archive-original");
      expect(headers.get("X-CSRF-Token")).toBe("test-csrf");
    }
  });
});
