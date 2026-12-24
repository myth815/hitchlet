import type { Duplex } from "node:stream";
import { z } from "zod";
import { isLeaseAccessible } from "@hitchlet/access";
import {
    AcceptedAcquireRequestSchema,
    type DesktopPack,
    type LeaseDesktopProtocol,
    type OpenRemoteSession,
    type RemoteProtocol,
    type RemoteTarget,
} from "@hitchlet/contracts";
import type {
    LeaseAccessContext,
    LeaseAccessReadPort,
} from "@hitchlet/contracts/lease-access";
import type { Principal } from "@hitchlet/identity";
import { LeaseTiming } from "@hitchlet/leases";

/** SSH credentials returned for a ready endpoint. */
interface EndpointSshCredential
{
    /** Protocol marker. */
    readonly protocol: "ssh";
    /** Private key authorized by the original binding. */
    readonly privateKey: string;
}

/** VNC credentials returned for a ready endpoint. */
interface EndpointVncCredential
{
    /** Protocol marker. */
    readonly protocol: "vnc";
    /** Password authorized by the original binding. */
    readonly password: string;
}

/**
 * Opens the bound consumer stream.
 * @param signal - Cancellation for the connection attempt.
 * @returns Connected consumer stream.
 */
type EndpointDial = (signal: AbortSignal) => Promise<Duplex>;

/**
 * Runs a relayed connection for this endpoint.
 * @param use - Callback owning the connected stream.
 * @param signal - Cancellation for the relay operation.
 */
type EndpointRelay = (
    use: (socket: Duplex) => Promise<void>,
    signal: AbortSignal,
) => Promise<void>;

/**
 * Reads original credentials for a ready endpoint.
 * @returns Credentials bound to the original service.
 */
type EndpointCredentials = () => Promise<EndpointSshCredential | EndpointVncCredential>;

/**
 * Reads the current controller time.
 * @returns Current time in Unix milliseconds.
 */
type ControllerClock = () => number;

const delivery: z.ZodType<DeliveryAccess> = z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    username: z.string().min(1).optional(),
    hostKeyFingerprint: z.string().nullable().optional(),
});

/** Remote endpoint shape delivered to the browser session workflow. */
export interface RemoteEndpoint
{
    /** Delivered host address. */
    host: string;
    /** Delivered service port. */
    port: number;
    /** Original binding identity. */
    binding: string;
    /** SSH host key fingerprint, when observed. */
    hostKeyFingerprint?: string;
    /** Delivered account name, when required. */
    username?: string;
    /** Original lease generation. */
    generation?: number;
    /** Opens the bound consumer stream. */
    dial?: EndpointDial;
    /** Runs a relayed connection for this endpoint. */
    relay?: EndpointRelay;
    /** Reads original credentials for this ready endpoint. */
    credentials?: EndpointCredentials;
}

/** Minimal Ticket identity used for lease target projection. */
interface LeaseTargetTicketIdentity
{
    /** Original Ticket identity. */
    readonly id: string;
}

/** Page of ready Tickets visible to one authenticated consumer. */
export interface LeaseTargetTicketPage
{
    /** Ticket identities in this page. */
    readonly items: readonly LeaseTargetTicketIdentity[];
    /** Opaque continuation, or null when this page is complete. */
    readonly nextCursor: string | null;
}

/** Owner-scoped query for ready Tickets that can carry lease delivery. */
export interface LeaseTargetTicketQuery
{
    /** Only ready Tickets are considered. */
    readonly phase: "ready";
    /** Maximum Tickets requested from the page. */
    readonly limit: number;
    /** Opaque continuation from the previous page. */
    readonly cursor?: string | undefined;
}

/** Narrow owner-scoped Ticket listing port used for lease targets. */
export interface LeaseTargetTickets
{
    /**
     * Lists ready Tickets for one consumer.
     * @param consumerId - Authenticated owner identity.
     * @param query - Ready phase page query.
     * @returns One page of Ticket identities.
     */
    list(
        consumerId: string,
        query: LeaseTargetTicketQuery,
    ): Promise<LeaseTargetTicketPage>;
}

/** Managed remote service operations used by tenant delivery targets. */
export interface LeaseTargetRemote
{
    /**
     * Lists ready managed protocols for an owned Ticket.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket identity.
     * @returns Ready managed service protocols.
     */
    available(
        owner: string,
        ticket: string,
    ): Promise<readonly LeaseDesktopProtocol[]>;
    /**
     * Reads a managed endpoint for a requested service.
     * @param owner - Authenticated owner identity.
     * @param ticket - Ticket identity.
     * @param protocol - Requested service protocol.
     * @param desktop - Requested desktop pack for VNC.
     * @returns Managed endpoint, when available.
     */
    endpoint(
        owner: string,
        ticket: string,
        protocol: LeaseDesktopProtocol,
        desktop?: DesktopPack,
    ): Promise<RemoteEndpoint | undefined>;
}

/** Explicit ports and facts used to judge tenant lease delivery targets. */
export interface LeaseTargetPorts
{
    /** Ready Ticket pagination within the owner's scope. */
    readonly tickets: LeaseTargetTickets;
    /** Owner-scoped Lease facts. */
    readonly leases: LeaseAccessReadPort;
    /** Whether encrypted access secrets are configured. */
    readonly hasLeaseSecrets: boolean;
    /** Managed service endpoint reader, when Docker remote services are configured. */
    readonly remote?: LeaseTargetRemote;
    /** Controller clock in Unix milliseconds. */
    readonly now?: ControllerClock;
}

/** Delivered protocol and endpoint derived from one accepted request. */
interface LeaseTargetEntry
{
    /** Protocol selected by the accepted request. */
    readonly protocol: RemoteProtocol;
    /** Endpoint recorded by the verified delivery. */
    readonly endpoint: RemoteEndpoint;
}

/** Delivery fields decoded from the original persisted delivery record. */
interface DeliveryAccess
{
    /** Delivered host address. */
    readonly host: string;
    /** Delivered service port. */
    readonly port: number;
    /** Delivered account name, when applicable. */
    readonly username?: string | undefined;
    /** Delivered SSH host key fingerprint, when applicable. */
    readonly hostKeyFingerprint?: string | null | undefined;
}

/**
 * Determines whether an authenticated principal may use consumer remote delivery.
 * @param actor - Authenticated principal facts.
 * @returns Whether the principal may use consumer remote services.
 */
export function canUseConsumerRemote(actor: Principal): boolean
{
    return (
        actor.consumerStatus === "active" &&
        actor.role !== "viewer" &&
        actor.scopes.includes("tickets:write")
    );
}

/** Judges tenant lease delivery targets while administrative devices remain separate. */
export class LeaseTargets
{
    /** Narrow ready Ticket listing port. */
    private readonly tickets: LeaseTargetTickets;
    /** Owner-scoped Lease facts port. */
    private readonly leases: LeaseAccessReadPort;
    /** Whether encrypted access secrets are configured. */
    private readonly hasLeaseSecrets: boolean;
    /** Managed service endpoint reader, when configured. */
    private readonly remote: LeaseTargetRemote | undefined;
    /** Controller clock in Unix milliseconds. */
    private readonly now: ControllerClock;
    /** Lease usage policy applying first use and expiry. */
    private readonly timing: LeaseTiming = new LeaseTiming();

    /**
     * Connects tenant target judgment to Ticket, Lease and delivery facts.
     * @param ports - Ticket, Lease, secret, remote and clock ports.
     */
    public constructor(ports: LeaseTargetPorts)
    {
        this.tickets = ports.tickets;
        this.leases = ports.leases;
        this.hasLeaseSecrets = ports.hasLeaseSecrets;
        this.remote = ports.remote;
        this.now = ports.now ?? Date.now;
    }

    /**
     * Lists lease targets visible to an authorized consumer.
     * @param actor - Authenticated principal.
     * @returns Lease targets offered by the owner's ready Tickets.
     */
    public async list(actor: Principal): Promise<RemoteTarget[]>
    {
        if (!canUseConsumerRemote(actor))
        {
            return [];
        }
        const targets: RemoteTarget[] = [];
        let cursor: string | undefined;
        do
        {
            const page: LeaseTargetTicketPage = await this.tickets.list(actor.consumerId, {
                phase: "ready",
                limit: 100,
                cursor,
            });
            const candidates: (RemoteTarget | undefined)[] = await Promise.all(
                page.items.map((ticket: LeaseTargetTicketPage["items"][number]) =>
                    this.listTicket(actor, ticket.id),
                ),
            );
            targets.push(
                ...candidates.filter(
                    (target: RemoteTarget | undefined): target is RemoteTarget =>
                        target !== undefined,
                ),
            );
            cursor = page.nextCursor ?? undefined;
        }
        while (cursor);
        return targets;
    }

    /**
     * Builds one lease target from its ready protocols.
     * @param actor - Authenticated principal.
     * @param ticketId - Original Ticket identity.
     * @returns Lease target when at least one protocol is available.
     */
    private async listTicket(actor: Principal, ticketId: string): Promise<RemoteTarget | undefined>
    {
        const [entry, enabled]: [
            LeaseTargetEntry | undefined,
            readonly LeaseDesktopProtocol[],
        ] = await Promise.all([
            this.lease(actor, ticketId),
            this.remote
                ? this.remote.available(actor.consumerId, ticketId)
                : Promise.resolve([]),
        ]);
        const protocols: RemoteProtocol[] = [
            ...new Set<RemoteProtocol>([
                ...enabled,
                ...(entry ? [entry.protocol] : []),
            ]),
        ];
        if (!protocols.length)
        {
            return undefined;
        }
        return {
            kind: "lease",
            id: ticketId,
            name: "Ticket " + ticketId.slice(0, 8),
            protocols,
        };
    }

    /**
     * Resolves a tenant lease endpoint for the requested protocol.
     * @param actor - Authenticated principal.
     * @param input - Requested lease session identity and protocol.
     * @returns Verified endpoint, when available.
     */
    public async resolve(
        actor: Principal,
        input: OpenRemoteSession,
    ): Promise<RemoteEndpoint | undefined>
    {
        if (input.kind !== "lease")
        {
            return undefined;
        }
        if (canUseConsumerRemote(actor) && input.protocol !== "rdp")
        {
            const managed: RemoteEndpoint | undefined = await this.remote?.endpoint(
                actor.consumerId,
                input.id,
                input.protocol,
                input.desktop,
            );
            if (managed)
            {
                return managed;
            }
        }
        if (input.desktop)
        {
            return undefined;
        }
        const entry: LeaseTargetEntry | undefined = await this.lease(actor, input.id);
        return entry?.protocol === input.protocol ? entry.endpoint : undefined;
    }

    /**
     * Judges whether the owner's current lease exposes one delivery endpoint.
     * @param actor - Authenticated principal.
     * @param id - Original Ticket identity.
     * @returns Verified protocol and endpoint, when accessible.
     */
    private async lease(
        actor: Principal,
        id: string,
    ): Promise<LeaseTargetEntry | undefined>
    {
        if (!canUseConsumerRemote(actor))
        {
            return undefined;
        }
        const context: LeaseAccessContext | undefined =
            await this.leases.readLeaseAccessContext(id, actor.consumerId);
        const generation: number | null | undefined = context?.facts.generation;
        if (
            !context ||
            generation == null ||
            !["docker", "tart", "hyperv"].includes(context.executionMode ?? "") ||
            !isLeaseAccessible(context.facts, generation, this.now(), this.timing)
        )
        {
            return undefined;
        }
        const request: ReturnType<typeof AcceptedAcquireRequestSchema.safeParse> =
            AcceptedAcquireRequestSchema.safeParse(context.readAcceptedRequest());
        if (!request.success)
        {
            return undefined;
        }
        const protocol: "ssh" | "rdp" | "vnc" | "none" = request.data.access.protocol;
        if (protocol === "none")
        {
            return undefined;
        }
        if (
            protocol === "vnc" &&
            (context.executionMode !== "docker" ||
                !this.hasLeaseSecrets ||
                !context.accessSecretRef)
        )
        {
            return undefined;
        }
        const parsed: ReturnType<typeof delivery.safeParse> = delivery.safeParse(
            context.readDeliveryAccess(),
        );
        if (!parsed.success)
        {
            return undefined;
        }
        const {
            host,
            port,
            username,
            hostKeyFingerprint,
        }: DeliveryAccess = parsed.data;
        if (
            protocol === "ssh" &&
            (!this.hasLeaseSecrets ||
                !context.accessSecretRef ||
                !hostKeyFingerprint ||
                !username)
        )
        {
            return undefined;
        }
        const endpoint: RemoteEndpoint = {
            host,
            port,
            binding: context.leaseId,
            generation,
            ...(hostKeyFingerprint ? { hostKeyFingerprint } : {}),
            ...(username ? { username } : {}),
        };
        return { protocol, endpoint };
    }
}
