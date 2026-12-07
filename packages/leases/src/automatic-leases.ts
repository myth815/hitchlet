import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { LeaseOperations } from "@hitchlet/contracts/lease-environment";
import type { AutomaticLeaseCandidate, AutomaticLeaseCriteria, AutomaticLeaseWork } from "./renewal-store.js";
import { LeaseTiming } from "./lease-timing.js";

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
    const now: number = this.now();
        const criteria: AutomaticLeaseCriteria = LeaseTiming.automaticRenewalCriteria(now);
        for (const candidate of await this.work.automaticCandidates(criteria))
    {
      if (!this.isDue(candidate, now))
      {
        continue;
      }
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

  /**
   * Applies the accepted Lease first-use and renewal timing policy to a storage candidate.
   * @param candidate - Durable facts returned by the adapter.
   * @param now - Current Unix time in milliseconds.
   * @returns Whether the automatic Lease action is due.
   */
  private isDue(candidate: AutomaticLeaseCandidate, now: number): boolean
  {
    if (candidate.expiresAtMs <= now || candidate.renewUntilMs <= now)
    {
      return false;
    }
    if (candidate.claimedAtMs === null)
    {
      return candidate.claimByMs !== null && candidate.claimByMs > now;
    }
    const automaticHorizonMs: number = Math.min(
      candidate.renewUntilMs,
      candidate.startsAtMs + candidate.automaticHorizonSeconds * 1000,
    );
        const renewalAdvanceMs: number = LeaseTiming.automaticRenewalAdvanceMs(candidate.requestedSeconds);
    return candidate.expiresAtMs < automaticHorizonMs && candidate.expiresAtMs <= now + renewalAdvanceMs;
  }
}
