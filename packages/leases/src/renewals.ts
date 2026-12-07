import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "@hitchlet/contracts/internal";
import { type LeaseRenewalView, type RenewReceipt, type RenewRequest } from "@hitchlet/contracts";
import { conflict, notFound, preconditionFailed } from "@hitchlet/contracts/application-errors";
import type { ConfirmLeaseDecision, FirstUseTimeoutPort, LeaseOperations, LeaseRenewalResult } from "@hitchlet/contracts/lease-environment";
import type { PendingRenewal, RenewalContext, RenewalReplay, RenewalScope, RenewalStore, RenewalSubmission, RenewalTerms } from "./renewal-store.js";

/** Submits lease proposals and reconciles the original durable decisions. */
export class LeaseService implements LeaseOperations
{
    /**
     * Receives the replaceable lease persistence adapter and clock.
     * @param store - Persistence for the lease and its original decision records.
     * @param firstUseTimeout - Joint first-use rejection and Ticket return.
     * @param now - Clock in Unix milliseconds.
     * @param id - Generator for new proposals and operations.
     */
    public constructor(
        private readonly store: RenewalStore,
        private readonly firstUseTimeout: FirstUseTimeoutPort,
        private readonly now: () => number = Date.now,
        private readonly id: () => string = randomUUID,
    )
    {
    }

    /**
     * Renews a lease under its accepted manual authority.
     * @param consumerId - Authenticated Ticket owner.
     * @param ticketId - Original Ticket.
     * @param key - Owner-scoped request key.
     * @param request - Observed version and optional requested duration.
     * @returns Original outcome, including replay of a previous proposal.
     */
    public renew(consumerId: string, ticketId: string, key: string, request: RenewRequest): Promise<LeaseRenewalResult>
    {
        return this.submitRenewal(consumerId, ticketId, key, request, "tickets.renew");
    }

    /**
     * Records first use or renewal under the owner's frozen automatic authority.
     * @param consumerId - Owner of the enrolled Ticket.
     * @param ticketId - Original Ticket verified as ready.
     * @param request - Lease generation and version observed by the reconciler.
     */
    public async maintainAutomatically(
        consumerId: string,
        ticketId: string,
        request: Pick<RenewRequest, "generation" | "expectedLeaseVersion">,
    ): Promise<void>
    {
        const key: string = `${ticketId}:${request.generation}:${request.expectedLeaseVersion}`;
        await this.submitRenewal(consumerId, ticketId, key, request, "tickets.lease_automatic");
    }

    /**
     * Identifies a replay or atomically proposes a new lease decision.
     * @param consumerId - Authenticated Ticket owner.
     * @param ticketId - Original Ticket.
     * @param key - Request key.
     * @param request - Observed generation and version.
     * @param scope - Frozen automatic or manual authority.
     * @returns Current outcome of the original proposal.
     */
    private async submitRenewal(
        consumerId: string,
        ticketId: string,
        key: string,
        request: RenewRequest,
        scope: RenewalScope,
    ): Promise<LeaseRenewalResult>
    {
        const requestHash: string = createHash("sha256").update(canonicalJson({ ticketId, request })).digest("hex");
        const prior: RenewalReplay | undefined = await this.store.replay(consumerId, key, scope);
        if (prior)
        {
            return this.outcome(ticketId, consumerId, replayId(prior, requestHash));
        }

        const lease: RenewalContext | undefined = await this.store.context(ticketId, consumerId);
        if (!lease)
        {
            throw notFound();
        }
        if (lease.phase !== "ready" || lease.state !== "active")
        {
            throw conflict("lease_not_renewable");
        }
        if (lease.grantRevoked)
        {
            throw conflict("profile_grant_revoked");
        }
        if (!lease.executionMode)
        {
            throw conflict("execution_mode_unsupported");
        }
        if (lease.generation !== request.generation)
        {
            throw preconditionFailed("generation_conflict");
        }
        if (lease.version !== request.expectedLeaseVersion)
        {
            throw preconditionFailed("lease_version_conflict");
        }

        const now: number = this.now();
        const { expiresAt, renewUntil, claimBy, claimedAt, authorityUntilMs }: RenewalContext = lease;
        if (expiresAt === null || expiresAt <= now || renewUntil === null || renewUntil <= now)
        {
            throw conflict("lease_expired");
        }

        const renewalLimit: number = Math.min(renewUntil, authorityUntilMs ?? renewUntil);
        if (renewalLimit <= now)
        {
            throw conflict("lease_lifetime_exhausted");
        }

        const terms: RenewalTerms = lease.readTerms();
        const ttl: number = request.requestedTtlSec ?? terms.requestedSeconds;
        if (ttl > terms.maximumTtlSeconds)
        {
            throw new RangeError("requestedTtlSec exceeds the accepted maximum TTL");
        }

        const initial: boolean = claimedAt === null;
        const automatic: boolean = scope === "tickets.lease_automatic";
        if (automatic !== lease.automatic)
        {
            throw conflict("lease_not_renewable");
        }
        if (initial && (claimBy === null || claimBy <= now))
        {
            throw conflict("claim_deadline_expired");
        }

        const horizon: number = lease.startsAt !== null && lease.automaticHorizonSeconds !== null
            ? Math.min(lease.startsAt + lease.automaticHorizonSeconds * 1000, renewalLimit)
            : Math.min(expiresAt, renewalLimit);
        const proposedExpiresAt: number = automatic && initial
            ? Math.min(expiresAt, renewalLimit)
            : Math.min(now + ttl * 1000, automatic ? horizon : renewalLimit);
        if (automatic && !initial && proposedExpiresAt <= expiresAt)
        {
            throw conflict("lease_not_renewable");
        }
        if (proposedExpiresAt <= now)
        {
            throw conflict("lease_lifetime_exhausted");
        }

        const decisionDeadline: number = Math.min(expiresAt, renewalLimit, now + 10_000, initial && claimBy !== null ? claimBy : Infinity);
        if (now >= decisionDeadline)
        {
            throw conflict("renewal_deadline_expired");
        }

        const renewalId: string = this.id();
        const outcome: RenewalSubmission = await this.store.propose({
            ticketId,
            consumerId,
            key,
            idempotencyScope: scope,
            requestHash,
            renewalId,
            operationId: this.id(),
            generation: request.generation,
            expectedVersion: request.expectedLeaseVersion,
            proposedExpiresAt,
            decisionDeadline,
            initial,
            executionMode: lease.executionMode,
            now,
        });
        if (outcome === "created")
        {
            return this.outcome(ticketId, consumerId, renewalId);
        }

        const winner: RenewalReplay | undefined = await this.store.replay(consumerId, key, scope);
        if (winner)
        {
            return this.outcome(ticketId, consumerId, replayId(winner, requestHash));
        }
        if (await this.store.hasPending(ticketId, consumerId))
        {
            throw conflict("renewal_in_progress");
        }
        if (outcome === "version_changed")
        {
            throw preconditionFailed("lease_version_conflict");
        }
        throw conflict();
    }

    /**
     * Reconciles pending decisions from their durable identity.
     * @returns Number of lease decisions recorded in the pass.
     * @throws The original failure or an aggregate of failures, reported after the pass.
     */
    public async reconcilePending(): Promise<number>
    {
        let decided: number = 0;
        const failures: unknown[] = [];
        for (const proposal of await this.store.pending(this.now()))
        {
            try
            {
                if (await this.decide(proposal, this.now()))
                {
                    decided++;
                }
            }
            catch (error: unknown)
            {
                failures.push(error);
            }
        }
        if (failures.length === 1)
        {
            throw failures[0];
        }
        if (failures.length > 1)
        {
            throw new AggregateError(failures, "Pending renewal reconciliation failed");
        }
        return decided;
    }

    /**
     * Revalidates a proposal and submits its original decision to the persistence fence.
     * @param proposal - Current proposal and lease facts.
     * @param now - Decision time in Unix milliseconds.
     * @returns Whether a decision was recorded.
     */
    private async decide(proposal: PendingRenewal, now: number): Promise<boolean>
    {
        const { decisionDeadline, expiresAt, proposedExpiresAt, claimBy, authorityUntilMs }: PendingRenewal = proposal;
        if (decisionDeadline !== null && decisionDeadline <= now)
        {
            if (!proposal.initial)
            {
                return this.store.rejectExpiredRenewal(proposal.id, now);
            }
            return this.firstUseTimeout.expireFirstUse({ renewalId: proposal.id, cleanupId: this.id(), now });
        }

        if (
            proposal.phase !== "ready" || proposal.state !== "active"
            || !proposal.executionMode || proposal.version !== proposal.expectedVersion
            || proposal.grantRevoked || decisionDeadline === null
            || expiresAt === null || expiresAt <= now || proposedExpiresAt === null || proposedExpiresAt <= now
            || (authorityUntilMs !== undefined && (authorityUntilMs <= now || proposedExpiresAt > authorityUntilMs))
            || (proposal.initial && (claimBy === null || claimBy <= now))
        )
        {
            await this.store.rejectChanged(proposal.id, now);
            return true;
        }

        const claimedAt: number = proposal.claimedAt ?? now;
        const receipt: RenewReceipt = {
            renewalId: proposal.id,
            ticketId: proposal.ticketId,
            generation: proposal.generation,
            leaseId: proposal.leaseId,
            leaseVersion: proposal.proposedVersion,
            claimedAt: iso(claimedAt),
            expiresAt: iso(proposedExpiresAt),
            renewUntil: iso(proposal.renewUntil === null
                ? null
                : Math.min(proposal.renewUntil, authorityUntilMs ?? proposal.renewUntil)),
            offlineEnforcement: "not_guaranteed",
            guardAcknowledgementId: null,
        };
        const confirmation: ConfirmLeaseDecision = {
            renewalId: proposal.id,
            ticketId: proposal.ticketId,
            consumerId: proposal.consumerId,
            now,
            claimedAt,
            receipt,
        };
        return proposal.initial
            ? this.store.confirmFirstUse(confirmation)
            : this.store.confirm(confirmation);
    }

    /**
     * Reads the view of an original renewal.
     * @param consumerId - Authenticated owner.
     * @param ticketId - Original Ticket.
     * @param renewalId - Original renewal.
     * @returns The owner-visible view, if present.
     */
    public get(consumerId: string, ticketId: string, renewalId: string): Promise<LeaseRenewalView | null>
    {
        return this.store.read(ticketId, consumerId, renewalId);
    }

    /**
     * Projects the current consumer response for an original renewal.
     * @param ticketId - Original Ticket.
     * @param consumerId - Authenticated owner.
     * @param renewalId - Original renewal.
     * @returns Consumer outcome of the proposal.
     */
    private async outcome(ticketId: string, consumerId: string, renewalId: string): Promise<LeaseRenewalResult>
    {
        const view: LeaseRenewalView | null = await this.get(consumerId, ticketId, renewalId);
        if (!view)
        {
            throw new Error("Renewal is unavailable");
        }
        if (view.state === "confirmed" && view.confirmedReceipt)
        {
            return { outcome: "confirmed", renewalId, receipt: view.confirmedReceipt };
        }
        if (view.state === "pending")
        {
            const lease: RenewalContext | undefined = await this.store.context(ticketId, consumerId);
            return {
                outcome: "pending",
                renewal: view,
                lastConfirmedExpiresAt: iso(lease?.expiresAt ?? null),
            };
        }
        return {
            outcome: "rejected",
            renewal: view,
            reasonCode: view.reasonCode ?? "renewal_rejected",
        };
    }
}

/**
 * Checks that a replay's key belongs to this exact request.
 * @param replay - Durable record for a request key.
 * @param hash - Hash of the request being read.
 * @returns Original proposal identity.
 */
function replayId(replay: RenewalReplay, hash: string): string
{
    if (replay.requestHash !== hash)
    {
        throw conflict("idempotency_key_reused");
    }
    if (replay.renewalId === null)
    {
        throw new Error("Renewal idempotency record is incomplete");
    }
    return replay.renewalId;
}

/**
 * Formats a durable lease time using the public protocol representation.
 * @param milliseconds - Time in Unix milliseconds, or null for an absent time.
 * @returns UTC timestamp.
 */
function iso(milliseconds: number | null): string
{
    return new Date(milliseconds ?? 0).toISOString();
}
