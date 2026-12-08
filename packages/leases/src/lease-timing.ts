import {
    HITCHLET_PLATFORM_EXPIRY_POLICY_ID,
    HITCHLET_PLATFORM_LEASE_SECONDS,
    HITCHLET_PLATFORM_MAX_LEASE_SECONDS,
} from "@hitchlet/contracts/admin";
import type { AcceptedTicketApplication } from "@hitchlet/contracts/ticket-admission";
import type {
    InitialLeaseWindow,
    InitialLeaseWindowPort,
    LeaseUsageFacts,
    LeaseUsagePort,
    ProvisioningLeaseTerms,
} from "@hitchlet/contracts/lease-environment";
import type { AutomaticLeaseCriteria } from "./renewal-store.js";

/** Evaluates the Lease's usage status and computes the window handed to the delivery transaction. */
export class LeaseTiming implements InitialLeaseWindowPort, LeaseUsagePort
{
    /** Lowest permitted automatic renewal lead time. */
    public static readonly minimumAutomaticRenewalAdvanceMs: number = 2_000;

    /** Upper bound shared by the automatic Lease scan and its SQL candidate filter. */
    public static readonly maximumAutomaticRenewalAdvanceMs: number = 30_000;

    /** Renewal lead time added for each second in the accepted requested TTL. */
    public static readonly automaticRenewalAdvancePerSecondMs: number = 500;

    /**
     * Supplies the Lease-owned scan window and exact per-lease lead-time policy to persistence.
     * @param nowMs - Current scan time in Unix milliseconds.
     * @returns Criteria for selecting only due automatic Lease work.
     */
    public static automaticRenewalCriteria(nowMs: number): AutomaticLeaseCriteria
    {
        return {
            nowMs,
            minimumAdvanceMs: LeaseTiming.minimumAutomaticRenewalAdvanceMs,
            advancePerRequestedSecondMs: LeaseTiming.automaticRenewalAdvancePerSecondMs,
            maximumAdvanceMs: LeaseTiming.maximumAutomaticRenewalAdvanceMs,
        };
    }

    /**
     * Determines how far before expiry an automatic renewal may be proposed.
     * @param requestedSeconds - Original accepted Lease duration.
     * @returns Renewal lead time in milliseconds, clamped to the existing 2–30 second policy.
     */
    public static automaticRenewalAdvanceMs(requestedSeconds: number): number
    {
        if (!Number.isSafeInteger(requestedSeconds) || requestedSeconds < 1)
        {
            throw new RangeError("Invalid requested Lease duration");
        }
        return Math.max(
            LeaseTiming.minimumAutomaticRenewalAdvanceMs,
            Math.min(
                LeaseTiming.maximumAutomaticRenewalAdvanceMs,
                LeaseTiming.automaticRenewalAdvancePerSecondMs * requestedSeconds,
            ),
        );
    }

    /**
     * Checks whether the Lease has been accepted and remains usable.
     * @param facts - Committed Lease state, first use and expiry.
     * @param now - Observation time in Unix milliseconds.
     * @returns Whether the active Lease permits use.
     */
    public isUsable(facts: LeaseUsageFacts, now: number): boolean
    {
        const until: number | null = this.usableUntil(facts);
        return until !== null && until > now;
    }

    /**
     * Returns the exclusive use deadline for an accepted active Lease.
     * @param facts - Committed Lease state, first use and authority.
     * @returns The deadline, or null when the Lease grants no use.
     */
    public usableUntil(facts: LeaseUsageFacts): number | null
    {
        if (!Number.isSafeInteger(facts.claimedAtMs)
            || facts.state !== "active"
            || facts.expiresAtMs === null
            || !Number.isSafeInteger(facts.expiresAtMs)
            || (facts.authorityUntilMs !== undefined && !Number.isSafeInteger(facts.authorityUntilMs)))
        {
            return null;
        }
        return Math.min(facts.expiresAtMs, facts.authorityUntilMs ?? facts.expiresAtMs);
    }

    /**
     * Sets fixed-term Lease conditions for a platform-owned environment.
     * @param provisioningSeconds - Delivery window of the selected environment.
     * @param requestedSeconds - Optional duration selected by the administrator.
     * @returns Frozen terms used by the ordinary first-use and expiry workflow.
     */
    public platformTerms(provisioningSeconds: number, requestedSeconds: number = HITCHLET_PLATFORM_LEASE_SECONDS): AcceptedTicketApplication["lease"]
    {
        if (!Number.isSafeInteger(requestedSeconds) || requestedSeconds < 1
            || requestedSeconds > HITCHLET_PLATFORM_MAX_LEASE_SECONDS)
        {
            throw new RangeError("Invalid platform Lease duration");
        }
        return {
            requestedSeconds,
            maximumLifetimeSeconds: requestedSeconds,
            maximumTtlSeconds: requestedSeconds,
            queueTimeoutSeconds: provisioningSeconds,
            provisioningTimeoutSeconds: provisioningSeconds,
            expiryPolicyId: HITCHLET_PLATFORM_EXPIRY_POLICY_ID,
        };
    }

    /**
     * Calculates the initial Lease window from the frozen terms and handoff time.
     * @param terms - Approved initial duration and renewal horizon.
     * @param starts - Handoff start in Unix milliseconds.
     * @returns The usable window, or undefined when the terms or clock are invalid.
     */
    public openInitialWindow(terms: ProvisioningLeaseTerms, starts: number): InitialLeaseWindow | undefined
    {
        const initialClaimBy: number = starts + 600_000;
        const initialExpiry: number = starts + terms.requestedSeconds * 1000;
        const maximumRenewal: number = starts + terms.maximumLifetimeSeconds * 1000;
        const authority: number = terms.authorityUntilMs ?? maximumRenewal;
        if (![starts, initialClaimBy, initialExpiry, maximumRenewal, authority].every(Number.isSafeInteger)
            || initialExpiry <= starts || maximumRenewal < initialExpiry || authority <= starts)
        {
            return undefined;
        }
        const claimBy: number = Math.min(initialClaimBy, terms.authorityUntilMs ?? initialClaimBy);
        const expires: number = Math.min(initialExpiry, authority);
        const renewUntil: number = Math.min(maximumRenewal, authority);
        return { starts, claimBy, expires, renewUntil };
    }
}
