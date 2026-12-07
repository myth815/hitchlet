import { describe, expect, it, vi } from "vitest";
import type { EnvironmentQueryService } from "@hitchlet/contracts/environment-query";
import {
  EnvironmentQueries,
  cursorEncode,
  type EnvironmentReadStore,
} from "@hitchlet/environments";

describe("portable environment queries", () => {
  it("passes scope and the stable cursor to an injected read store", async () => {
    const store: EnvironmentReadStore = {
      environmentPage: vi.fn().mockResolvedValue([]),
      environmentDetail: vi.fn().mockResolvedValue(null),
      environmentTicket: vi.fn().mockResolvedValue("ticket-a"),
    };
    const queries: EnvironmentQueryService = new EnvironmentQueries(store);

    await expect(
      queries.environments("owner-a", false, {
        filter: "active",
        cursor: cursorEncode(1000, "environment-a"),
        limit: 3,
      }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(store.environmentPage).toHaveBeenCalledWith({
      consumerId: "owner-a",
      includeTopology: false,
      filter: "active",
      cursor: { createdAt: 1000, id: "environment-a" },
      limit: 4,
    });
    await expect(
      queries.environment(null, true, "environment-a"),
    ).resolves.toBeNull();
    expect(store.environmentDetail).toHaveBeenCalledWith({
      consumerId: null,
      includeTopology: true,
      id: "environment-a",
    });
    await expect(queries.environmentTicket("environment-a")).resolves.toBe(
      "ticket-a",
    );
  });
});
