import { randomUUID } from "node:crypto";
import type { ExpiredFirstUseProposal } from "@hitchlet/contracts/lease-environment";
import { LeaseService } from "@hitchlet/leases";
import { TicketLifecycle } from "@hitchlet/tickets";
import type {
  FirstUseTimeoutTransition,
  TicketLifecycleSnapshot,
} from "@hitchlet/contracts/ticket-lifecycle";
import type { RenewalStore } from "@hitchlet/leases";

/** The proposal is tied to one owner, generation and Ticket revision. */
interface FirstUseTarget {
  readonly ticket: TicketLifecycleSnapshot;
  readonly consumerId: string;
  readonly generation: number;
}

/** Commits rejection and the Ticket's return together when the proposal expires. */
interface FirstUseSettlement {
  expiredFirstUseTarget(
    proposal: ExpiredFirstUseProposal,
  ): Promise<FirstUseTarget | undefined>;
  commitExpiredFirstUse(
    proposal: ExpiredFirstUseProposal,
    target: FirstUseTarget,
    transition: FirstUseTimeoutTransition | undefined,
  ): Promise<boolean>;
}

/**
 * Connects lease decisions to the Ticket lifecycle and first-use settlement.
 * @param store - Durable lease decisions and the atomic first-use settlement port.
 * @param now - Clock for the lease service and contract adapter.
 * @param id - Generator of original proposal and operation identities.
 * @returns The assembled lease use case.
 */
export function composeLeaseService(
  store: RenewalStore & FirstUseSettlement,
  now: () => number = Date.now,
  id: () => string = randomUUID,
): LeaseService {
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
