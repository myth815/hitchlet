import type { LeaseRenewalView, RenewReceipt } from "@hitchlet/contracts";

/** Durable key namespaces for lease proposals. */
export type RenewalScope = "tickets.renew" | "tickets.lease_automatic";

/** Runtime modes with an existing online lease decision path. */
export type RenewableExecutionMode = "simulator" | "portainer" | "tart" | "hyperv";

/** Frozen timeout preferences of the accepted acquisition. */
export interface RenewalTerms
{
    /** Default extension requested at acquisition. */
    readonly requestedSeconds: number;
    /** Highest permitted extension per decision. */
    readonly maximumTtlSeconds: number;
}

/** Current lease facts required to submit or decide a renewal. */
export interface RenewableLease
{
    /** Present Ticket phase. */
    readonly phase: string;
    /** Present lease state. */
    readonly state: string;
    /** Whether any frozen grant has been revoked. */
    readonly grantRevoked: boolean;
    /** Execution mode supporting the online lease decision, when recognized. */
    readonly executionMode: RenewableExecutionMode | undefined;
    /** Original allocation generation. */
    readonly generation: number;
    /** Current lease revision. */
    readonly version: number;
    /** First-use deadline in Unix milliseconds. */
    readonly claimBy: number | null;
    /** First confirmed use in Unix milliseconds. */
    readonly claimedAt: number | null;
    /** Last confirmed expiry in Unix milliseconds. */
    readonly expiresAt: number | null;
    /** Upper lifetime bound in Unix milliseconds. */
    readonly renewUntil: number | null;
}

/** An authority snapshot for a new renewal request. */
export interface RenewalContext extends RenewableLease
{
    /** Whether automatic first-use and renewal were authorized at acquisition. */
    readonly automatic: boolean;
    /** Original lease start in Unix milliseconds. */
    readonly startsAt: number | null;
    /** Maximum automatic lifespan in seconds. */
    readonly automaticHorizonSeconds: number | null;

    /**
     * Reads the immutable lease preferences from the same snapshot.
     * @returns The original accepted lease preferences.
     */
    readTerms(): RenewalTerms;
}

/** Original result for a renewal request key. */
export interface RenewalReplay
{
    /** Canonical hash of the request recorded against the key. */
    readonly requestHash: string;
    /** Original proposal ID, or null for an incomplete persistence record. */
    readonly renewalId: string | null;
}

/** Intent committed atomically with the lease proposal and replay key. */
export interface RenewalProposal
{
    /** Ticket ID. */
    readonly ticketId: string;
    /** Authenticated Ticket owner. */
    readonly consumerId: string;
    /** Request key. */
    readonly key: string;
    /** Request namespace. */
    readonly idempotencyScope: RenewalScope;
    /** Canonical request hash. */
    readonly requestHash: string;
    /** Original proposal identity. */
    readonly renewalId: string;
    /** Original operation identity. */
    readonly operationId: string;
    /** Allocation generation fence. */
    readonly generation: number;
    /** Lease version fence. */
    readonly expectedVersion: number;
    /** Proposed expiry in Unix milliseconds. */
    readonly proposedExpiresAt: number;
    /** Latest decision time in Unix milliseconds. */
    readonly decisionDeadline: number;
    /** Whether the proposal also claims the lease for first use. */
    readonly initial: boolean;
    /** Execution mode of the original allocation. */
    readonly executionMode: RenewableExecutionMode;
    /** Submission time in Unix milliseconds. */
    readonly now: number;
}

/** A pending lease proposed earlier and its current decision facts. */
export interface PendingRenewal extends RenewableLease
{
    /** Original proposal identity. */
    readonly id: string;
    /** Ticket ID. */
    readonly ticketId: string;
    /** Ticket owner. */
    readonly consumerId: string;
    /** Stable associated lease ID. */
    readonly leaseId: string;
    /** Lease version expected when the proposal was created. */
    readonly expectedVersion: number;
    /** Lease version to commit. */
    readonly proposedVersion: number;
    /** Proposed expiry in Unix milliseconds. */
    readonly proposedExpiresAt: number | null;
    /** Latest decision time in Unix milliseconds. */
    readonly decisionDeadline: number | null;
    /** Whether the proposal additionally claims the lease. */
    readonly initial: boolean;
}

/** Decision that advances the proposal, the lease and the durable receipt together. */
export interface ConfirmRenewal
{
    /** Original proposal ID. */
    readonly renewalId: string;
    /** Original Ticket ID. */
    readonly ticketId: string;
    /** Ticket owner. */
    readonly consumerId: string;
    /** Whether the transaction also accepts the underlying contract for first use. */
    readonly initial: boolean;
    /** Decision time in Unix milliseconds. */
    readonly now: number;
    /** Confirmed first-use time in Unix milliseconds. */
    readonly claimedAt: number;
    /** Confirmed consumer receipt. */
    readonly receipt: RenewReceipt;
}

/** Result of attempting to submit the proposal against the observed lease. */
export type RenewalSubmission = "created" | "version_changed" | "constraint_conflict";

/** Persistence owned by the lease use case. */
export interface RenewalStore
{
    /**
     * Reads owner-scoped immutable authority and live lease facts.
     * @param ticketId - Ticket ID.
     * @param consumerId - Authenticated owner.
     * @returns Current owner-visible renewal context, if present.
     */
    context(ticketId: string, consumerId: string): Promise<RenewalContext | undefined>;

    /**
     * Reads a request key's original proposal.
     * @param consumerId - Scope owner.
     * @param key - Request key.
     * @param scope - Request namespace.
     * @returns Original request record, if committed.
     */
    replay(consumerId: string, key: string, scope: RenewalScope): Promise<RenewalReplay | undefined>;

    /**
     * Atomically creates the original proposal, operation and replay record.
     * @param input - Proposal and observed version.
     * @returns Whether the proposal won the lease or request-key race.
     */
    propose(input: RenewalProposal): Promise<RenewalSubmission>;

    /**
     * Checks if another request already owns the pending decision.
     * @param ticketId - Ticket ID.
     * @param consumerId - Authenticated owner.
     * @returns Whether the Ticket has a pending proposal.
     */
    hasPending(ticketId: string, consumerId: string): Promise<boolean>;

    /**
     * Reads original pending proposals in decision order.
     * @param now - Current decision clock in Unix milliseconds.
     * @returns Pending proposals visible to the reconcile lane.
     */
    pending(now: number): Promise<readonly PendingRenewal[]>;

    /**
     * Commits expiry, receipt and first-use contract acceptance with the existing fence.
     * @param input - Confirmed decision.
     * @returns Whether the transaction won the current decision fence.
     */
    confirm(input: ConfirmRenewal): Promise<boolean>;

    /**
     * Records a proposal invalidated before its decision deadline.
     * @param renewalId - Original proposal ID.
     * @param now - Decision time in Unix milliseconds.
     */
    rejectChanged(renewalId: string, now: number): Promise<void>;

    /**
     * Atomically closes the expired renewal and persists cleanup when necessary.
     * @param renewalId - Original proposal ID.
     * @param cleanupId - Identity of the cleanup intent.
     * @param now - Decision time in Unix milliseconds.
     */
    rejectExpired(renewalId: string, cleanupId: string, now: number): Promise<void>;

    /**
     * Reads a projected receipt through the owner's scope.
     * @param ticketId - Ticket ID.
     * @param consumerId - Authenticated owner.
     * @param renewalId - Original proposal ID.
     * @returns The public view, if visible.
     */
    read(ticketId: string, consumerId: string, renewalId: string): Promise<LeaseRenewalView | null>;
}

/** Owner-scoped first-use or renewal candidate with frozen automatic authority. */
export interface AutomaticLeaseCandidate
{
    /** Ticket ID. */
    readonly ticketId: string;
    /** Ticket owner. */
    readonly consumerId: string;
    /** Observed allocation generation. */
    readonly generation: number;
    /** Observed lease revision. */
    readonly leaseVersion: number;
}

/** Find automatic lease work which can be reconstructed from durable facts. */
export interface AutomaticLeaseWork
{
    /**
     * Scans enrolled, eligible leases.
     * @param now - Scan time in Unix milliseconds.
     * @returns Candidates in authoritative order.
     */
    automaticCandidates(now: number): Promise<readonly AutomaticLeaseCandidate[]>;
}
