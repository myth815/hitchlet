import type { ManagedNetworkView } from "@hitchlet/contracts";
import type { NetworkAdmission } from "@hitchlet/contracts/ticket-admission";

/** Gateway and NetBird resource group authorized for this Consumer. */
export type NetworkAccess = NetworkAdmission["access"];

/** Internal network resource including its provider journal. */
export type ManagedNetwork = ManagedNetworkView & Readonly<{
    /** Original creator, used for owner-only legacy and persistent networks. */
    ownerId: string;
    /** Frozen authority for the currently installed gateway. */
    access: NetworkAccess;
    /** Observed provider identity, once confirmed. */
    upstreamId: string | null;
    /** Remote create actions that must be resolved rather than resent. */
    attempted: readonly string[];
}>;

/** Connection between one original Ticket and a network. */
export type NetworkMember = Readonly<{
    /** Network used even during return. */
    network: ManagedNetwork;
    /** Applicant of this Ticket, independent of the network creator. */
    consumerId: string;
    /** Original authorized Ticket identity. */
    ticketId: string;
    /** Qualified native destination before publishing a route. */
    address: string | null;
    /** Verified provider route identity. */
    routeId: string | null;
    /** Reserved membership, native attachment status, or confirmed absence. */
    state: "reserved" | "attaching" | "attached" | "detached";
}>;

/** The gateway applies the verified managed reachability contract. */
export interface ManagedNetworkGateway
{
    /**
     * Reads the operator-authorized network scope for a tenant.
     * @param ownerId - Current Consumer.
     * @param automatic - Whether the application omitted a network choice.
     * @returns Gateway and group scope if configured for the owner.
     */
    authorize(ownerId: string, automatic?: boolean): Promise<NetworkAccess | undefined>;

    /**
     * Reads the dedicated routing interface for an unfiltered, single workload bridge.
     * @param nodeId - Authorized node colocated with the routing peer.
     * @returns Operator-verified interface, absent for ordinary gateways.
     */
    dockerRoutingInterface?(nodeId: string): string | undefined;

    /**
     * Projects the qualified coverage used at placement.
     * @param access - Gateway scope frozen for the network.
     * @returns Covered execution node identities.
     */
    nodes(access: NetworkAccess): readonly string[];

    /**
     * Checks the claimed node and observed native address against gateway coverage.
     * @param access - Gateway scope frozen for the network.
     * @param nodeId - Selected execution node.
     * @param address - Optional concrete workload address.
     * @returns Whether the gateway is authorized to route to the target.
     */
    canRoute(access: NetworkAccess, nodeId: string, address?: string): boolean;

    /**
     * Reads or creates the owned external network configuration.
     * @param network - Original network resource.
     * @returns Verified provider identity.
     */
    ensureNetwork(network: ManagedNetwork): Promise<string>;

    /**
     * Reads or creates just one member's destination.
     * @param network - Original network resource.
     * @param ticketId - Stable member identity.
     * @param address - Verified native destination.
     * @returns Verified provider route identity.
     */
    ensureRoute(network: ManagedNetwork, ticketId: string, address: string): Promise<string>;

    /**
     * Removes only the identified route and confirms absence.
     * @param network - Original network resource.
     * @param ticketId - Stable member identity.
     * @param address - Original native destination.
     * @param recordedId - Previously verified provider route identity, when available.
     */
    removeRoute(network: ManagedNetwork, ticketId: string, address: string, recordedId?: string): Promise<void>;

    /**
     * Removes an empty network and confirms its absence.
     * @param network - Original network resource.
     */
    removeNetwork(network: ManagedNetwork): Promise<void>;
}

/** Persistence contract of one network and its member attachments. */
export interface ManagedNetworkStore
{
    /**
     * Reads the original network resource.
     * @param id - Stable resource identity.
     * @param ownerId - Applicant for an authorized join or owner-only operation.
     * @returns Matching network, if present and authorized.
     */
    get(id: string, ownerId?: string): Promise<ManagedNetwork | undefined>;

    /**
     * Lists networks the Consumer can join.
     * @param ownerId - Current Consumer.
     * @param access - Current gateway scope of this applicant.
     * @returns Authorized public network views.
     */
    list(ownerId: string, access: NetworkAccess): Promise<ManagedNetworkView[]>;

    /**
     * Reads the stable Ticket membership.
     * @param ticketId - Original Ticket identity.
     * @returns The membership, when requested.
     */
    member(ticketId: string): Promise<NetworkMember | undefined>;

    /**
     * Records the intended native address before any external routing write.
     * @param ticketId - Original Ticket identity.
     * @param address - Concrete native destination.
     */
    beginAttach(ticketId: string, address: string): Promise<void>;

    /**
     * Records the authoritative external network identity.
     * @param id - Stable network identity.
     * @param upstreamId - Verified external identity.
     */
    bindNetwork(id: string, upstreamId: string): Promise<void>;

    /**
     * Records the verified route of the original member.
     * @param ticketId - Original Ticket identity.
     * @param routeId - Verified external route identity.
     */
    bindRoute(ticketId: string, routeId: string): Promise<void>;

    /**
     * Records confirmed absence and advances the network's independent lifetime.
     * @param ticketId - Original Ticket identity.
     */
    detached(ticketId: string): Promise<void>;

    /**
     * Prevents new memberships while revoking an idle network.
     * @param id - Stable network identity.
     * @param ownerId - Authenticated Consumer initiating closure.
     * @returns Whether the network had no active members.
     */
    beginClose(id: string, ownerId: string): Promise<boolean>;

    /**
     * Reads durable network resources that can be reconciled for closure.
     * @returns The pending network resources.
     */
    closing(): Promise<ManagedNetwork[]>;

    /**
     * Records provider absence and completes independent network closure.
     * @param id - Stable network identity.
     */
    closed(id: string): Promise<void>;
}
