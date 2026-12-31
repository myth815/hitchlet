import { describe, it, expect, vi } from "vitest";
import type {
  ArchivePlanningGroup,
  ArchiveQueueClaim,
  SQLiteCheckoutStorage,
} from "@hitchlet/sqlite/checkout-storage";
import { CheckoutArchiveQueue } from "../src/workflows/manage-storage/checkout-archive-queue.js";

describe("Checkout archive queue independent planning", () => {
  it("defers one unavailable group without blocking independent ready group", async () => {
    const groups: ArchivePlanningGroup[] = [
      { ownerId: "one", operationId: "pending", versions: [] },
      { ownerId: "two", operationId: "ready", versions: [] },
    ];
    const work = {
      ownerId: "two",
      operationId: "ready",
      claimId: "claim",
    } as ArchiveQueueClaim;
    let bound = false,
      claimed = false;
    const storage = {
      settleReadyArchiveQueue: vi.fn(async () => false),
      claimArchiveQueue: vi.fn(async () => {
        if (bound && !claimed) {
          claimed = true;
          return work;
        }
      }),
      nextArchivePlanningGroup: vi.fn(
        async (_due: string, excluded: readonly string[]) =>
          groups.find(
            (g) =>
              !excluded.includes(JSON.stringify([g.ownerId, g.operationId])),
          ),
      ),
      bindArchiveQueue: vi.fn(async () => {
        bound = true;
      }),
      transition: vi.fn(async () => undefined),
    };
    const plan = vi.fn(async (g: ArchivePlanningGroup) => {
      if (g.operationId === "pending") throw Error("source unavailable");
      return [];
    });
    const queue = new CheckoutArchiveQueue(
      storage as unknown as SQLiteCheckoutStorage,
      plan,
      { retryMs: 0 },
    );
    try {
      expect(await queue.claim()).toBe(work);
      expect(plan.mock.calls.map(([g]) => g.operationId)).toEqual([
        "pending",
        "ready",
      ]);
      expect(storage.transition).toHaveBeenCalledWith(
        "one",
        "pending",
        "partial",
        "archive_source_unconfirmed",
      );
      expect(storage.bindArchiveQueue).toHaveBeenCalledWith("two", "ready", []);
    } finally {
      queue.close();
    }
  });
});
