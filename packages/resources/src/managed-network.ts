import type { ManagedNetworkView, ProjectDirectory, ProjectService } from "@hitchlet/contracts";
import type { PrivateRouteTarget } from "@hitchlet/contracts/internal";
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
    /** Backend pinned by the first provision for this network. */
    transport?: "route" | "endpoint";
    /** Management instance recorded when the project chooses endpoints. */
    endpointOrigin?: string;
    /** Dedicated group, distinct from the applicant authorization scope. */
    projectGroupId?: string;
    /** Read-back identity of the group-only acceptance policy. */
    projectPolicyId?: string;
    /** Optional service and developer access identities for this project. */
    zone?: ProjectZone;
}>;

/** A service tied to the exact DNS record that the gateway verified. */
export type ServiceRecord = Readonly<{
    /** Opaque remote identity. */
    id: string;
    /** Complete address, scoped to the project. */
    name: string;
    /** Verified address or canonical name. */
    content: string;
    /** Record type in the authoritative zone. */
    type: "A" | "CNAME";
}>;

/** The publication belongs to just one workload generation. */
export type Publication = Readonly<{
    /** Zone recorded at registration. */
    zoneId: string;
    /** Stable member address. */
    hostname: string;
    /** Confirmed records used to fence deletion. */
    records: readonly ServiceRecord[];
    /** Declarations with the original alias collision outcomes. */
    services: ProjectDirectory["members"][number]["services"];
}>;

/** A specific, operator-associated registered development device. */
export type DeveloperBinding = Readonly<{
    /** Only this consumer's live membership can authorize the binding. */
    consumerId: string;
    /** Existing authenticated device enrollment. */
    enrollmentId: string;
    /** Corresponding peer on the isolated service. */
    peerId: string;
}>;

/** Remote identities retained until directory teardown is confirmed. */
export type DirectoryResourceId = "zoneId" | "policyId" | "groupId" | "nameserverId";

/** Verified resource identities in the original network journal. */
export type ProjectZone = Readonly<{
    /** Frozen project-specific DNS suffix. */
    domain: string;
    /** DNS zone on this installation. */
    zoneId?: string;
    /** Negative-answer service frozen together with the project suffix. */
    negativeResolver?: Readonly<{
        /** IPv4 target on the managed network. */
        ip: string;
        /** UDP service port. */
        port: number;
    }>;
    /** Split DNS assignment on this installation. */
    nameserverId?: string;
    /** Dedicated group for desired desktop access only. */
    groupId?: string;
    /** Sole policy between this group and project members. */
    policyId?: string;
    /** Applied device references, independent of individual ticket returns. */
    assigned: readonly DeveloperBinding[];
    /** An unconfirmed provider update is recovered by readback. */
    pending?: readonly DeveloperBinding[];
    /** Superseded full-group writes can still arrive. Reconcile these identities until group deletion. */
    uncertainPeers?: readonly string[];
}>;

/** One live member including evidence for its current allocation. */
export type LivePublication = Readonly<{
    /** Peer identity confirmed for this attached endpoint, never part of the public catalog. */
    publicKey: string | null;
    /** Consumer allowed to use the publication. */
    consumerId: string;
    /** Current names and declared ports. */
    publication: Publication;
}>;

/** Only the network adapter owns DNS and developer membership effects. */
export interface DirectoryGateway
{
    /**
     * Resolves the managed DNS assignment for this project, before endpoint startup.
     * @param network - Project with its original directory journal, if created.
     * @returns One split DNS target, or undefined for projects without it.
     */
    projectResolver?(network: ManagedNetwork): {
        /** Parent suffix reserved for project names. */
        domain: string;
        /** IPv4 address of the managed resolver. */
        address: string;
        /** UDP service port. */
        port: number;
    } | undefined;
    /** Deployment-authorized devices indexed by principal. */
    readonly developers: Readonly<Record<string, DeveloperBinding>>;
    /**
     * Publishes a new endpoint before ticket delivery.
     * @param member - Confirmed provider endpoint.
     * @param store - Original network ledger.
     */
    publish(member: NetworkMember, store: ManagedNetworkStore): Promise<void>;
    /**
     * Updates only the development devices on this network.
     * @param network - Project identity.
     * @param store - Original network ledger.
     * @param desired - Current authorized devices.
     */
    devices(network: ManagedNetwork, store: ManagedNetworkStore, desired: readonly DeveloperBinding[]): Promise<void>;
}

/** Identity of one operator-owned routing peer and its client group. */
type RoutingPeer = Readonly<{
    /** Existing automatic route. */
    routeId: string;
    /** Single routing device. */
    peerId: string;
    /** Group receiving only this exit. */
    groupId: string;
    /** Routing device and DNS server address inside the overlay. */
    ip: string;
}>;

/** Operator-owned routes bound to this member and never to the whole project. */
export type ProjectExit = RoutingPeer & Readonly<{
    /** Business name on the authorized profile. */
    name: string;
    /** Optional site with independent DNS and a single approved private service. */
    privateNetwork?: (RoutingPeer & PrivateRouteTarget) | undefined;
}>;

/** Connection between one original Ticket and a network. */
export type NetworkMember = Readonly<{
    /** Transport selected by the original frozen placement, absent on older tickets. */
    plannedTransport?: "route" | "endpoint";
    /** Network used even during return. */
    network: ManagedNetwork;
    /** Applicant of this Ticket, independent of the network creator. */
    consumerId: string;
    /** Original authorized Ticket identity. */
    ticketId: string;
    /** Selection frozen on acceptance, before choosing an execution node. */
    exit?: Readonly<{
        /** Exit alias on the selected profile revision. */
        name: string;
        /** Digest of the gateway and route identity on admission. */
        fingerprint: string;
    }>;
    /** Qualified native destination before publishing a route. */
    address: string | null;
    /** Verified provider route identity. */
    routeId: string | null;
    /** Ticket has completed physical return. */
    released?: true;
    /** Endpoint ownership evidence retained through cleanup. */
    endpoint?: EndpointBinding;
    /** Service ports declared on the accepted request. */
    services?: readonly ProjectService[];
    /** Reserved membership, native attachment status, or confirmed absence. */
    state: "reserved" | "attaching" | "attached" | "detached";
}>;

/** Non-secret identity recorded before any setup key can be issued. */
export type EndpointBinding = Readonly<{
    /** Execution node on which the sidecar runs. */
    nodeId: string;
    /** Stable name unique to this ticket. */
    hostname: string;
    /** A managed VM owns its peer directly. */
    guest?: "linux" | "macos";
    /** Hyper-V peers have separate control targets. Older Tart bindings omit this flag. */
    hyperv?: true;
    /** Digest-pinned client image for a Docker endpoint. */
    image?: string;
    /** Trusted Docker launcher digest. */
    launcherSha256?: string;
    /** Client-facing control service origin. */
    origin: string;
    /** Original allocation identity. */
    allocationId: string;
    /** Generation to which all effects belong. */
    generation: number;
    /** NetBird services use the enrolled device channel for this generation. */
    deviceRelay?: true;
    /** Frozen node transport for an isolated endpoint. */
    isolated?: Readonly<{
        /** Remote UDP transport address. */
        remoteIpv4: string;
        /** Local port reserved on this node. */
        port: number;
        /** First permitted remote port, defaulting to the local port. */
        remotePort?: number | undefined;
        /** Last permitted remote port, inclusive. */
        remotePortEnd?: number | undefined;
        /** Optional local address on which to publish the transport. */
        bindIpv4?: string | undefined;
    }>;
    /** Original route retained for recovery and cleanup even after a configuration change. */
    exit?: ProjectExit;
    /** Original native workload, either a container ID or a VM ID. */
    workloadId?: string;
    /** Separately identified peer sidecar. */
    peerContainerId?: string;
    /** Provider key identifier without any enrollment secret. */
    keyId?: string;
    /** Confirmed absence of the setup credential. */
    keyRemoved?: boolean;
    /** Management identity of the enrolled peer. */
    peerId?: string;
    /** Verified project address. */
    address?: string;
    /** Assigned fully qualified DNS name. */
    fqdn?: string;
    /** Published names for this generation only. */
    publication?: Publication;
    /** Public identity first observed by the trusted sidecar. */
    publicKey?: string;
}>;

/** Configuration resolved on a trusted execution node. */
export type EndpointConfiguration = Required<Pick<EndpointBinding, "image" | "origin" | "launcherSha256">> & Pick<EndpointBinding, "exit" | "deviceRelay"> & {
    /** A local allocation range is resolved before handing the endpoint to Docker. */
    isolated?: NonNullable<EndpointBinding["isolated"]> & {
        /** Last local port in the node pool, inclusive. */
        readonly portEnd?: number | undefined;
    };
    /** Verified executable bytes for the pre-start helper. */
    launcher: Uint8Array;
};

/** Project-specific gateway adapter. Only a trusted endpoint consumes the one-time secret. */
export interface EndpointGateway
{
    /** Fixed management instance for remote ownership checks. */
    readonly managementOrigin: string;
    /** Previously issued device memberships remain withdrawable after disabling new ones. */
    readonly publications?: DirectoryGateway | undefined;
    /** Optional deployment-owned service directory. */
    readonly directory?: DirectoryGateway | undefined;
    /**
     * Looks up configured exits without a live management call.
     * @returns Deployment-owned exit identities.
     */
    exits?(): readonly ProjectExit[];
    /**
     * Lists hosts configured for a managed Docker endpoint.
     * @returns Node IDs with a configured endpoint, including isolated endpoints.
     */
    dockerNodes?(): readonly string[];
    /**
     * Selects hosts that can keep the transport outside the workspace.
     * @returns Nodes configured with a separate endpoint namespace.
     */
    isolatedNodes?(): readonly string[];
    /**
     * Gets the configured Linux guest control origins by execution node.
     * @returns Nodes eligible for explicit project selection.
     */
    guestOrigins?(): Readonly<Record<string, string>>;
    /**
     * Lists approved Tart macOS guest control targets.
     * @returns Management origins indexed by execution node.
     */
    macosGuestOrigins?(): Readonly<Record<string, string>>;
    /**
     * Lists approved Hyper-V guest control targets.
     * @returns Node-scoped management origins reachable by Ubuntu guests.
     */
    hypervGuestOrigins?(): Readonly<Record<string, string>>;
    /**
     * Confirms current upstream ownership before reattaching a failed endpoint.
     * @param exit - Original selected exit.
     * @param projectGroupId - Membership group that must not distribute other routes.
     * @param zone - Existing scoped device access policy, if present.
     */
    verifyExit?(exit: ProjectExit, projectGroupId?: string, zone?: ProjectZone): Promise<void>;
    /**
     * Loads validated node configuration.
     * @param nodeId - Scheduled Docker node.
     * @returns Startup configuration or no endpoint for this node.
     */
    configuration(nodeId: string): Promise<EndpointConfiguration | undefined>;

    /**
     * Creates or recovers project resources before a single enrollment.
     * @param member - Original applicant and allocation.
     * @param store - Ledger for verified provider identities.
     * @returns One transient setup key for immediate consumption.
     */
    provision(member: NetworkMember, store: ManagedNetworkStore): Promise<string>;

    /**
     * Confirms the peer and retires its credential before application start.
     * @param member - Original applicant and allocation.
     * @param proof - Evidence read directly from the trusted client.
     * @param store - Ledger for verified provider identities.
     */
    verify(member: NetworkMember, proof: Required<Pick<EndpointBinding, "address" | "fqdn" | "publicKey">> &
        (Record<"peerContainerId", string> | Record<"vmId", string>), store: ManagedNetworkStore): Promise<void>;

    /**
     * Withdraws this member only, including unfinished enrollment.
     * @param member - Member being returned.
     * @param store - Ledger for verified provider identities.
     */
    detach(member: NetworkMember, store: ManagedNetworkStore): Promise<void>;

    /**
     * Removes owned project resources once all memberships are withdrawn.
     * @param network - Network whose admission is closed.
     * @param store - Ledger used when an earlier response was lost.
     */
    close(network: ManagedNetwork, store: ManagedNetworkStore): Promise<void>;
}

/** The gateway applies the verified managed reachability contract. */
export interface ManagedNetworkGateway
{
    /** Optional provider for pre-start managed peers. */
    readonly endpoints?: EndpointGateway;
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
     * @param store - Network journal for refusals and delayed receipts.
     */
    ensureNetwork(network: ManagedNetwork, store: ManagedNetworkStore): Promise<string>;

    /**
     * Reads or creates just one member's destination.
     * @param network - Original network resource.
     * @param ticketId - Stable member identity.
     * @param address - Verified native destination.
     * @returns Verified provider route identity.
     * @param store - Network journal for refusals and delayed receipts.
     */
    ensureRoute(network: ManagedNetwork, ticketId: string, address: string, store: ManagedNetworkStore): Promise<string>;

    /**
     * Removes only the identified route and confirms absence.
     * @param network - Original network resource.
     * @param ticketId - Stable member identity.
     * @param address - Original native destination.
     * @param recordedId - Previously verified provider route identity, when available.
     * @param store - Network journal for refusals and delayed receipts.
     */
    removeRoute(network: ManagedNetwork, ticketId: string, address: string, recordedId: string | undefined, store: ManagedNetworkStore): Promise<void>;

    /**
     * Removes an empty network and confirms its absence.
     * @param network - Original network resource.
     * @param store - Network journal for refusals and delayed receipts.
     */
    removeNetwork(network: ManagedNetwork, store: ManagedNetworkStore): Promise<void>;
}

/** Persistence contract of one network and its member attachments. */
export interface ManagedNetworkStore
{
    /**
     * Compares the previous DNS journal and records a verified effect.
     * @param network - Original snapshot.
     * @param zone - Replacement journal.
     */
    saveZone(network: ManagedNetwork, zone: ProjectZone): Promise<void>;
    /**
     * Stores a verified late directory identity before teardown.
     * @param network - Snapshot bound to the original endpoint project.
     * @param field - Previously unacknowledged object identity.
     * @param id - Verified provider object.
     */
    recordDirectoryWithdrawal(network: ManagedNetwork, field: DirectoryResourceId, id: string): Promise<void>;
    /**
     * Reads claimed project members and their independently published names.
     * @param id - Project ID.
     * @returns Running owners, uncertain owners who may only retain existing access, and live publications.
     */
    projectMembership(id: string): Promise<Readonly<{
        /** Claimed running members eligible for access. */
        active: ReadonlySet<string>;
        /** Existing devices may retain access while observation is unknown. */
        uncertain: ReadonlySet<string>;
        /** Verified names on the current project zone. */
        publications: readonly LivePublication[];
    }>>;
    /**
     * Returns the status of an existing registered device.
     * @param enrollmentId - Service-authenticated enrollment.
     * @returns A disconnected enrollment can retain existing membership.
     */
    developerStatus(enrollmentId: string): Promise<"online" | "offline" | "removed">;
    /**
     * Finds any network with device memberships to maintain or retire.
     * @returns Open projects with a dedicated device group.
     */
    developerProjects(): Promise<readonly string[]>;
    /**
     * Pins routing before creating a bridge that cannot host a sidecar.
     * @param ticketId - Original ticket.
     */
    pinRoute(ticketId: string): Promise<void>;

    /**
     * Lists outstanding endpoint withdrawals after physical return.
     * @returns Released ticket IDs, including prior failed attempts.
     */
    releasedEndpoints(): Promise<readonly string[]>;

    /**
     * Records a definitive refusal so an absent resource needs no reconciliation.
     * @param networkId - Original project.
     * @param effect - Name of the claimed provider operation.
     * @param status - Explicit provider refusal.
     */
    rejectEffect(networkId: string, effect: string, status: number): Promise<void>;

    /**
     * Returns only the members that received an enrollment credential.
     * @param networkId - Original project.
     * @returns Enrolling and confirmed peers authorized by the ledger.
     */
    endpointBindings(networkId: string): Promise<readonly EndpointBinding[]>;

    /**
     * Pins the first backend atomically with its member.
     * @param ticketId - Original ticket.
     * @param nodeId - Scheduled node.
     * @param managementOrigin - Instance owning the project group.
     * @param config - Frozen configuration without executable contents.
     */
    beginEndpoint(ticketId: string, nodeId: string, managementOrigin: string, config: (Omit<EndpointConfiguration, "launcher"> |
        (Required<Pick<EndpointBinding, "guest" | "origin">> & Pick<EndpointBinding, "hyperv"> & Partial<Record<"isolated", never>>)) & Pick<EndpointBinding, "hostname">): Promise<void>;

    /**
     * Records non-secret evidence for an unchanged member.
     * @param member - Expected ledger snapshot.
     * @param data - Replacement evidence.
     * @param active - Require live provision authority for new effects.
     */
    saveEndpoint(member: NetworkMember, data: EndpointBinding, active: boolean): Promise<void>;

    /**
     * Binds the remote object before the next effect.
     * @param networkId - Original project.
     * @param kind - Remote object role.
     * @param id - Verified provider identity.
     */
    bindProject(networkId: string, kind: "group" | "policy", id: string): Promise<void>;

    /**
     * Rejects stale or cancelled operations before authorizing enrollment.
     * @param member - Expected ledger snapshot.
     */
    assertEndpointActive(member: NetworkMember): Promise<void>;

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
     * @returns Authorized networks with their internal transport selection.
     */
    list(ownerId: string, access: NetworkAccess): Promise<(ManagedNetworkView & Pick<ManagedNetwork, "transport">)[]>;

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
     * Retains a late receipt before deletion without delivering the member.
     * @param networkId - Original project.
     * @param upstreamId - Verified remote object.
     * @param member - Original ticket and address for a member route.
     */
    recordWithdrawal(networkId: string, upstreamId: string, member?: Readonly<{
        /** Original claim identity. */
        ticketId: string;
        /** Confirmed native destination. */
        address: string;
    }>): Promise<void>;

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
