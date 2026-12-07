import type {
    InitialLeaseWindow,
    InitialLeaseWindowPort,
    LeaseUsageFacts,
    LeaseUsagePort,
    ProvisioningLeaseTerms,
} from "@hitchlet/contracts/lease-environment";

/** Evaluates the Lease's usage status and computes the window handed to the delivery transaction. */
export class LeaseTiming implements InitialLeaseWindowPort, LeaseUsagePort
{
    /**
     * Checks whether the Lease has been accepted and remains usable.
     * @param facts - Committed Lease state, first use and expiry.
     * @param now - Observation time in Unix milliseconds.
     * @returns Whether the active Lease permits use.
     */
    public isUsable(facts: LeaseUsageFacts, now: number): boolean
    {
        return Number.isSafeInteger(facts.claimedAtMs)
            && facts.state === "active"
            && facts.expiresAtMs !== null
            && Number.isSafeInteger(facts.expiresAtMs)
            && facts.expiresAtMs > now;
    }

    /**
     * Calculates the initial Lease window from the frozen terms and handoff time.
     * @param terms - Approved initial duration and renewal horizon.
     * @param starts - Handoff start in Unix milliseconds.
     * @returns The usable window, or undefined when the terms or clock are invalid.
     */
    public openInitialWindow(terms: ProvisioningLeaseTerms, starts: number): InitialLeaseWindow | undefined
    {
        const claimBy: number = starts + 600_000;
        const expires: number = starts + terms.requestedSeconds * 1000;
        const renewUntil: number = starts + terms.maximumLifetimeSeconds * 1000;
        if (![starts, claimBy, expires, renewUntil].every(Number.isSafeInteger) || expires <= starts || renewUntil < expires)
        {
            return undefined;
        }
        return { starts, claimBy, expires, renewUntil };
    }
}
