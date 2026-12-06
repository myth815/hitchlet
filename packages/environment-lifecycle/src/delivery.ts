import type { OwnedResource, ReadyReceipt } from "@hitchlet/execution-contract";

/** Verified native allocation and the original operation fence for its handoff. */
export interface Handoff
{
    /** Verified native readiness receipt. */
    readonly receipt: ReadyReceipt;
    /** Mode used to create and inspect the allocated resources. */
    readonly executionMode: string;
    /** Identifier of the original provisioning operation. */
    readonly operationId: string;
    /** Owner token for the current operation claim. */
    readonly token: string;
    /** Version of the claimed operation. */
    readonly operationVersion: number;
    /** Allocation receiving the verified evidence. */
    readonly allocationId: string;
    /** Native allocation generation represented by the receipt. */
    readonly generation: number;
    /** Current allocation control version. */
    readonly controlVersion: number;
    /** Ticket receiving the environment. */
    readonly ticketId: string;
    /** Resolved provisioning contract for this allocation. */
    readonly contractId: string;
    /** Owned resources and references verified for this generation. */
    readonly objects: readonly OwnedResource[];
    /** Latest time at which the workflow can commit readiness, in epoch milliseconds. */
    readonly provisionDeadline: number;
}

/** Verified handoff and its initial lease window, ready for a single commit. */
export interface ReadyHandoff extends Omit<Handoff, "provisionDeadline">
{
    /** Lease start in epoch milliseconds. */
    readonly starts: number;
    /** Initial claim deadline in epoch milliseconds. */
    readonly claimBy: number;
    /** Initial expiry in epoch milliseconds. */
    readonly expires: number;
    /** Maximum renewal horizon in epoch milliseconds. */
    readonly renewUntil: number;
}

/** Frozen terms used to calculate the initial lease window. */
export interface ProvisioningLeaseTerms
{
    /** Initial duration approved in the resource request, in seconds. */
    readonly requestedSeconds: number;
    /** Maximum total duration approved for renewal, in seconds. */
    readonly maximumLifetimeSeconds: number;
}

/** Persistence needed to start or hand off an allocation. */
export interface DeliveryStore
{
    /**
     * Records provisioning if the reservation is still eligible.
     * @param ticketId - Original Ticket receiving the environment.
     * @param now - Timestamp of the claimed provision operation.
     */
    markProvisioning(ticketId: string, now: number): Promise<void>;

    /**
     * Reads the frozen lease terms while the Ticket is provisioning.
     * @param ticketId - Original Ticket receiving the environment.
     * @returns Approved lease terms, or undefined when the Ticket is missing or no longer provisioning.
     */
    provisioningLeaseTerms(ticketId: string): Promise<ProvisioningLeaseTerms | undefined>;

    /**
     * Commits the receipt, allocation, lease and capacity together.
     * @param input - Verified resources and lease window tied to the original claim.
     * @remarks The adapter must verify operation ownership and versions inside the transaction.
     */
    completeReady(input: ReadyHandoff): Promise<void>;
}

/** Records the tenant-facing lifecycle around a verified environment. */
export class DeliverEnvironment
{
    /**
     * Sets up the handoff workflow without access to the native provider.
     * @param store - Ticket and allocation transaction adapter.
     * @param now - Controller clock.
     * @param onProvisioned - Optional wake-up for a committed handoff.
     */
    public constructor(
        private readonly store: DeliveryStore,
        private readonly now: () => number,
        private readonly onProvisioned?: (ticketId: string) => void,
    )
    {
    }

    /**
     * Moves a reserved Ticket into provisioning.
     * @param ticketId - Original Ticket receiving the environment.
     * @param now - Timestamp of the claimed provision operation.
     */
    public begin(ticketId: string, now: number): Promise<void>
    {
        return this.store.markProvisioning(ticketId, now);
    }

    /**
     * Commits native readiness and the pending consumer handoff in one transaction.
     * @param input - Verified resources, receipt and claimed operation identity.
     * @returns Whether the Ticket was eligible for the verified handoff.
     * @remarks Publication wakes lease reconciliation after the transaction commits.
     */
    public async confirm(input: Handoff): Promise<boolean>
    {
        const { provisionDeadline, ...handoff }: Handoff = input;
        const lease: ProvisioningLeaseTerms | undefined =
            await this.store.provisioningLeaseTerms(handoff.ticketId);
        if (!lease || provisionDeadline <= this.now())
        {
            return false;
        }

        const starts: number = this.now();
        const claimBy: number = starts + 600_000;
        const expires: number = starts + lease.requestedSeconds * 1000;
        const renewUntil: number =
            starts + lease.maximumLifetimeSeconds * 1000;
        if (
            ![starts, claimBy, expires, renewUntil].every(Number.isSafeInteger) ||
            expires <= starts ||
            renewUntil < expires ||
            starts >= provisionDeadline
        )
        {
            return false;
        }

        await this.store.completeReady({ ...handoff, starts, claimBy, expires, renewUntil });
        this.onProvisioned?.(handoff.ticketId);
        return true;
    }
}
