import type { Storage } from "../../persistence/index.js";
import { SQLiteRenewalStore } from "../storage/renewal-store.js";
import { ApplicationError } from "../../common/application-error.js";
import type { LeaseService } from "./leases.js";

/**
 * Checks an owner's frozen authority for server-managed acceptance.
 * @param storage - Active controller database.
 * @param consumerId - Authenticated Ticket owner.
 * @param ticketId - Original durable Ticket identifier.
 * @returns Whether the request opted into automatic acceptance.
 */
export function isAutomaticConsumerTicket(
  storage: Storage,
  consumerId: string,
  ticketId: string,
): Promise<boolean> {
  return new SQLiteRenewalStore(storage).isAutomaticTicket(
    consumerId,
    ticketId,
  );
}

const expectedClaimConflicts: ReadonlySet<ApplicationError["code"]> = new Set([
  "claim_deadline_expired",
  "generation_conflict",
  "lease_expired",
  "lease_lifetime_exhausted",
  "lease_not_renewable",
  "lease_version_conflict",
  "not_found",
  "profile_grant_revoked",
  "renewal_deadline_expired",
  "renewal_in_progress",
]);

/** Prepares acceptance and authorized renewals for verified allocations. */
export class ConsumerTicketLifecycle {
  private readonly store: SQLiteRenewalStore;

  /**
   * Shares the existing renewal transaction and its Foundation acceptance.
   * @param storage - Active controller database.
   * @param leases - Lease service used to prepare acceptance and renewals.
   * @param now - Clock used by the lease lane when finding eligible records.
   */
  public constructor(
    storage: Storage,
    private readonly leases: Pick<LeaseService, "maintainAutomatically">,
    private readonly now: () => number = Date.now,
  ) {
    this.store = new SQLiteRenewalStore(storage);
  }

  /**
   * Scans committed provisioning facts so a lost notification cannot strand a Ticket.
   */
  public async reconcile(): Promise<void> {
    for (const row of await this.store.automaticLeases(this.now())) {
      try {
        await this.leases.maintainAutomatically(
          row.consumer_id,
          row.ticket_id,
          {
            generation: Number(row.generation),
            expectedLeaseVersion: Number(row.lease_version),
          },
        );
      } catch (error: unknown) {
        if (
          !(
            error instanceof ApplicationError &&
            expectedClaimConflicts.has(error.code)
          )
        ) {
          throw error;
        }
      }
    }
  }
}
