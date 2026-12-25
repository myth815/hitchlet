import { describe, expect, it } from "vitest";
import type {
  TicketDetailFacts,
  TicketListEntry,
  TicketPageRequest,
  TicketViewReader,
} from "@hitchlet/contracts/ticket-operations";
import type { CursorPage } from "@hitchlet/contracts";
import type {
  LeaseUsageFacts,
  LeaseUsagePort,
} from "@hitchlet/contracts/lease-environment";
import { TicketQueries } from "../../src/lifecycle/ticket-queries.js";

describe("Ticket detail projection", () =>
{
  it("interprets durable cleanup blocker facts as Ticket-owned reasons", async () =>
  {
    const details: TicketDetailFacts = {
      ticket: {
        id: "ticket-1",
        phase: "releasing",
      } as unknown as TicketDetailFacts["ticket"],
      observation: { state: null, observedAtMs: null },
      cleanupBlockers: [
        {
          managedResourceId: "resource-1",
          kind: "storage_mount",
          retainUntilMs: 1_800_000_000_000,
        },
      ],
    };
    const reader: TicketViewReader = {
      /**
       * Reads the same isolated Ticket detail used by both authorized paths.
       * @returns The fixture Ticket facts.
       */
      async get(): Promise<TicketDetailFacts | null>
      {
        return details;
      },
      /**
       * Reads the privileged view of the isolated Ticket detail.
       * @returns The fixture Ticket facts.
       */
      async getAny(): Promise<TicketDetailFacts | null>
      {
        return details;
      },
      /**
       * Supplies an empty page for this detail-only scenario.
       * @param _consumerId - Fixture owner.
       * @param _query - Unused page request.
       * @returns An empty Ticket page.
       */
      async page(
        _consumerId: string,
        _query: TicketPageRequest,
      ): Promise<CursorPage<TicketListEntry>>
      {
        return { items: [], nextCursor: null };
      },
    };
    const leaseUsage: LeaseUsagePort = {
      /**
       * No Lease can be used in this releasing Ticket fixture.
       * @param _facts - Committed Lease facts.
       * @param _now - Observation time.
       * @returns Whether the Lease permits use.
       */
      isUsable(_facts: LeaseUsageFacts, _now: number): boolean
      {
        return false;
      },
    };
    const queries: TicketQueries = new TicketQueries(
      reader,
      leaseUsage,
      () => false,
      () => 1_700_000_000_000,
    );

    const result: Awaited<ReturnType<TicketQueries["get"]>> =
      await queries.get("consumer-1", "ticket-1");

    expect(result?.cleanupBlockedResources).toEqual([
      {
        managedResourceId: "resource-1",
        kind: "storage_mount",
        reasonCodes: ["cleanup_blocked"],
        retainUntil: "2027-01-15T08:00:00.000Z",
        nextCheckAt: null,
      },
    ]);
  });
});
