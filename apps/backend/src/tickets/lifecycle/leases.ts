import { randomUUID } from "node:crypto";
import type { ExpiredFirstUseProposal } from "@hitchlet/contracts/lease-environment";
import { LeaseService } from "@hitchlet/leases";
import { SQLiteRenewalStore } from "@hitchlet/sqlite/tickets";
import { TicketLifecycle } from "@hitchlet/tickets";
import type { Storage } from "../../persistence/index.js";

export type { LeaseService } from "@hitchlet/leases";

/**
 * Connects lease decisions to SQLite and first-use Foundation acceptance.
 * @param storage - Controller storage for the shared transaction.
 * @param now - Clock for the lease service and contract adapter.
 * @param id - Generator of original proposal and operation identities.
 * @returns The assembled lease use case.
 */
export function createLeaseService(
  storage: Storage,
  now: () => number = Date.now,
  id: () => string = randomUUID,
): LeaseService {
  const store = new SQLiteRenewalStore(storage, now);
  return new LeaseService(store, { expireFirstUse }, now, id);

  /**
   * Connects a Lease decision to the Ticket return and their shared transaction.
   * @param proposal - The expired first-use decision.
   * @returns Whether the transaction recorded the rejection.
   */
  async function expireFirstUse(
    proposal: ExpiredFirstUseProposal,
  ): Promise<boolean> {
    const target = await store.expiredFirstUseTarget(proposal);
    if (!target) return false;
    const transition = new TicketLifecycle(target.ticket).firstUseTimedOut();
    return store.commitExpiredFirstUse(proposal, target, transition);
  }
}
