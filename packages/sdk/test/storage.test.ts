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
});
