import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { LeaseOperations } from "@hitchlet/contracts/lease-environment";
import type { AutomaticLeaseWork } from "./renewal-store.js";

const expectedClaimConflicts: ReadonlySet<ApplicationError["code"]> = new Set<ApplicationError["code"]>([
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
export class ConsumerTicketLifecycle
{

  /**
   * Shares the existing renewal transaction and its Foundation acceptance.
   * @param work - Source of committed automatic lease candidates.
   * @param leases - Lease service used to prepare acceptance and renewals.
   * @param now - Clock used by the lease lane when finding eligible records.
   */
  public constructor(
    private readonly work: AutomaticLeaseWork,
    private readonly leases: Pick<LeaseOperations, "maintainAutomatically">,
    private readonly now: () => number = Date.now,
  )
  {
  }

  /**
   * Scans committed provisioning facts so a lost notification cannot strand a Ticket.
   */
  public async reconcile(): Promise<void>
  {
    const failures: unknown[] = [];
    for (const candidate of await this.work.automaticCandidates(this.now()))
    {
      try
      {
        await this.leases.maintainAutomatically(
          candidate.consumerId,
          candidate.ticketId,
          {
            generation: candidate.generation,
            expectedLeaseVersion: candidate.leaseVersion,
          },
        );
      }
      catch (error: unknown)
      {
        if (
          !(
            error instanceof ApplicationError &&
            expectedClaimConflicts.has(error.code)
          )
        )
        {
          failures.push(error);
        }
      }
    }
    if (failures.length === 1)
    {
      throw failures[0];
    }
    if (failures.length > 1)
    {
      throw new AggregateError(failures, "Automatic lease reconciliation failed for " + failures.length + " Tickets");
    }
  }
}
