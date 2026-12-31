import {
    ConsumerTicketSummaryPageSchema,
    ConsumerTicketViewSchema,
    TicketSummaryPageSchema,
    type ConsumerTicketSummary,
    type ConsumerTicketView,
    type CursorPage,
    type TicketSummary,
    type TicketView,
} from "@hitchlet/contracts";
import type { LeaseUsageFacts, LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import type {
    TicketDetailFacts,
    TicketHealthObservation,
    TicketListEntry,
    TicketPageRequest,
    TicketReadOperations,
    TicketViewReader,
} from "@hitchlet/contracts/ticket-operations";
import type { ConsumerTicketProgress } from "@hitchlet/contracts/ticket-lifecycle";
import { TicketLifecycle } from "./ticket-lifecycle.js";

const storageReturnProjection: unique symbol = Symbol("storageReturnProjection");

/** Projects committed Ticket and Lease facts into the owner's view. */
export class TicketQueries implements TicketReadOperations
{
    /**
     * Connects Ticket queries to the Lease usage and Node observation policies.
     * @param reader - Authorized Ticket and lease facts.
     * @param leaseUsage - Lease policy for confirming current usage.
     * @param isNodeObservationFresh - The same freshness policy used by Node admission.
     * @param now - Observation clock.
     */
    public constructor(
        private readonly reader: TicketViewReader,
        private readonly leaseUsage: LeaseUsagePort,
        private readonly isNodeObservationFresh: (observedAtMs: number | null, now: number) => boolean,
        private readonly now: () => number = Date.now,
    )
    {
    }

    /**
     * Reads a page of the owner's Ticket summaries.
     * @param consumerId - Authenticated consumer.
     * @param query - Page cursor and filters.
     * @returns The requested page.
     */
    public async list(consumerId: string, query: TicketPageRequest): Promise<CursorPage<TicketSummary>>
    {
        const { items, nextCursor }: CursorPage<TicketListEntry> = await this.reader.page(consumerId, query);
        return TicketSummaryPageSchema.parse({ items: items.map(this.summary), nextCursor });
    }

    /**
     * Reads the corresponding consumer lifecycle for every Ticket on the page.
     * @param consumerId - Authenticated consumer.
     * @param query - Page cursor and filters.
     * @returns The consumer-visible page.
     */
    public async listConsumer(consumerId: string, query: TicketPageRequest): Promise<CursorPage<ConsumerTicketSummary>>
    {
        const { items, nextCursor }: CursorPage<TicketListEntry> = await this.reader.page(consumerId, query);
        const now: number = this.now();
        return ConsumerTicketSummaryPageSchema.parse({
            items: items.map(this.consumerSummary.bind(this, now)),
            nextCursor,
        });
    }

    /**
     * Extracts the Ticket summary from the joined page.
     * @param entry - Ticket summary and Lease facts from the same read.
     * @returns The Ticket summary.
     */
    private summary(entry: TicketListEntry): TicketSummary
    {
        return entry.ticket;
    }

    /**
     * Projects the consumer status from a page entry.
     * @param now - Shared page observation time.
     * @param entry - Ticket summary and Lease facts from the same read.
     * @returns The consumer summary.
     */
    private consumerSummary(now: number, entry: TicketListEntry): ConsumerTicketSummary
    {
        return { ...entry.ticket, ...this.progress(entry.ticket, entry.lease, now) };
    }

    /**
     * Reads an authorized Ticket view.
     * @param consumerId - Authenticated consumer.
     * @param ticketId - Original Ticket identity.
     * @returns The owned Ticket when present.
     */
    public async get(consumerId: string, ticketId: string): Promise<TicketView | null>
    {
        return this.projectDetail(await this.reader.get(consumerId, ticketId));
    }

    /**
     * Reads a Ticket after a privileged caller has been authorized.
     * @param ticketId - Original Ticket identity.
     * @returns The Ticket when present.
     */
    public async getAny(ticketId: string): Promise<TicketView | null>
    {
        return this.projectDetail(await this.reader.getAny(ticketId));
    }

    /**
     * Assembles the authorized detail with health evaluated at the time of the read.
     * @param detail - Persisted detail and its environment observation.
     * @returns The public Ticket detail, or null when the reader found no accessible Ticket.
     */
    private projectDetail(detail: TicketDetailFacts | null): TicketView | null
    {
        if (detail === null)
        {
            return null;
        }
        const ticket: TicketView = {
            ...detail.ticket,
            lease: this.projectLease(detail),
            health: this.projectHealth(detail.ticket.phase, detail.observation, this.now()),
            cleanupBlockedResources: detail.cleanupBlockers.map(this.projectCleanupBlocker),
        };
        // Only the consumer Ticket view contains the Storage result. Other uses
        // of the same Ticket strictly validate the original TicketView shape.
        if ("storageReturn" in detail && typeof detail.storageReturn === "object" && detail.storageReturn !== null)
        {
            Object.defineProperty(ticket, storageReturnProjection, { value: detail.storageReturn });
        }
        return ticket;
    }

    /**
     * Caps current access times while retaining the original Lease facts for closed Tickets.
     * @param detail - Captured Ticket, Lease, and live inherited authority.
     * @returns The Lease view with its currently available deadlines.
     */
    private projectLease(detail: TicketDetailFacts): TicketView["lease"]
    {
        const { lease, phase }: TicketDetailFacts["ticket"] = detail.ticket;
        const authorityUntilMs: number | undefined = detail.authorityUntilMs;
        if (phase !== "ready" || lease === null || authorityUntilMs === undefined)
        {
            return lease;
        }
        if (authorityUntilMs <= 0)
        {
            return { ...lease, claimBy: null, expiresAt: null, renewUntil: null };
        }
        const authorityUntil: string = new Date(authorityUntilMs).toISOString();
        return {
            ...lease,
            claimBy: this.boundLeaseDeadline(lease.claimBy, authorityUntil),
            expiresAt: this.boundLeaseDeadline(lease.expiresAt, authorityUntil),
            renewUntil: this.boundLeaseDeadline(lease.renewUntil, authorityUntil),
        };
    }

    /**
     * Clamps an available Lease deadline to the current inherited authority.
     * @param deadline - Confirmed duration deadline, if present.
     * @param authority - Absolute limit inherited from the ancestor chain.
     * @returns The earlier timestamp or null when the Lease has no deadline.
     */
    private boundLeaseDeadline(deadline: string | null, authority: string): string | null
    {
        return deadline !== null && Date.parse(deadline) > Date.parse(authority) ? authority : deadline;
    }

    /**
     * Projects durable cleanup facts into Ticket-owned blocker semantics.
     * @param blocker - A persisted managed resource that still prevents return completion.
     * @returns The stable owner-visible blocker summary.
     */
    private projectCleanupBlocker(blocker: TicketDetailFacts["cleanupBlockers"][number]): TicketView["cleanupBlockedResources"][number]
    {
        return {
            managedResourceId: blocker.managedResourceId,
            kind: blocker.kind,
            reasonCodes: ["cleanup_blocked"],
            retainUntil: blocker.retainUntilMs === null ? null : new Date(blocker.retainUntilMs).toISOString(),
            nextCheckAt: null,
        };
    }

    /**
     * Applies Ticket phase and freshness rules to the recorded environment observation.
     * @param phase - Current phase of the Ticket.
     * @param observation - Raw environment health and observation time.
     * @param now - Current time in epoch milliseconds.
     * @returns Health and status reasons visible in the Ticket detail.
     */
    private projectHealth(phase: TicketSummary["phase"], observation: TicketHealthObservation, now: number): TicketView["health"]
    {
        const timestamp: number | null = observation.observedAtMs;
        const observedAt: string | null = timestamp === null ? null : new Date(timestamp).toISOString();
        if (phase === "provisioning")
        {
            return { state: "preparing", observedAt, reasonCodes: [] };
        }
        if (phase !== "ready" || timestamp === null || timestamp > now)
        {
            return { state: "unknown", observedAt, reasonCodes: ["observation_unavailable"] };
        }
        if (!this.isNodeObservationFresh(timestamp, now))
        {
            return { state: "unknown", observedAt, reasonCodes: ["observation_stale"] };
        }
        const observed: string | null = observation.state;
        const state: TicketView["health"]["state"] =
            observed === "healthy" || observed === "degraded" || observed === "lost" ? observed : "unknown";
        return { state, observedAt, reasonCodes: state === "healthy" ? [] : [`node_${state}`] };
    }

    /**
     * Projects the same committed Ticket into the consumer lifecycle.
     * @param ticket - Authorized Ticket view.
     * @returns Current consumer progress without a lifecycle write.
     */
    public forConsumer(ticket: TicketView): ConsumerTicketView
    {
        const lease: TicketView["lease"] = ticket.lease;
        const expiresAt: string | null = lease?.expiresAt ?? null;
        const facts: LeaseUsageFacts = {
            claimedAtMs: lease?.claimedAt == null ? null : Date.parse(lease.claimedAt),
            expiresAtMs: expiresAt === null ? null : Date.parse(expiresAt),
            state: lease?.state ?? null,
        };
        const state: ConsumerTicketProgress = this.progress(ticket, facts, this.now(), ticket.scheduling?.reasonCodes[0]);
        const storageReturn: unknown = storageReturnProjection in ticket ? ticket[storageReturnProjection] : undefined;
        return ConsumerTicketViewSchema.parse({
            ...ticket,
            ...state,
            ...(typeof storageReturn === "object" && storageReturn !== null ? storageReturn : {}),
            expiresAt: facts.claimedAtMs === null ? null : expiresAt,
            environmentId: state.status === "pending" ? null : ticket.environmentId,
        });
    }

    /**
     * Maps Ticket and Lease decisions to the observable lifecycle.
     * @param ticket - Original Ticket facts.
     * @param lease - Confirmed lease usage facts.
     * @param now - Shared observation time.
     * @param pendingReason - Optional scheduling reason in the detail projection.
     * @returns The consumer lifecycle and its reason when available.
     */
    private progress(ticket: TicketSummary, lease: LeaseUsageFacts, now: number, pendingReason?: string): ConsumerTicketProgress
    {
        return new TicketLifecycle({
            ticketId: ticket.id,
            phase: ticket.phase,
            version: ticket.version,
            firstUseConfirmed: lease.claimedAtMs !== null,
            terminalReason: ticket.terminalReason,
        }).consumerProgress(ticket.phase === "ready" && this.leaseUsage.isUsable(lease, now), pendingReason);
    }
}
