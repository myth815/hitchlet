import {
    TicketEvidenceKind,
    type ITicketPolicy,
    type OfferTicketCommand,
    type Ticket,
    type TicketPolicyContext,
} from "@differentiableai/foundation/tickets";
import type { AcceptedAcquireRequest } from "@hitchlet/contracts";
import type { AcceptedTicketApplication } from "@hitchlet/contracts/ticket-admission";
import {
    LeaseContractEvidenceKind,
    type LeaseContractEvidence,
} from "@hitchlet/contracts/ticket-return";

export { LeaseContractEvidenceKind, type LeaseContractEvidence } from "@hitchlet/contracts/ticket-return";

/** Frozen constraints that a downstream consumer may only narrow. */
export interface LeaseContractPlacement
{
    /** Immutable image version from the original admission. */
    readonly imageVersionId: string;
    /** Frozen revision of the granted network policy. */
    readonly networkRevisionId: string;
    /** Kind of environment authorized by this contract. */
    readonly kind: AcceptedAcquireRequest["kind"];
    /** Required host access protocol without consumer credential material. */
    readonly accessProtocol: AcceptedAcquireRequest["access"]["protocol"];
    /** Explicit guest OS restriction, when selected. */
    readonly guestOs: NonNullable<AcceptedAcquireRequest["guestOs"]> | null;
    /** Admissible CPU architectures. */
    readonly architectures: readonly string[];
    /** Admissible provider types. */
    readonly providers: readonly string[];
    /** Admissible sites within the current installation. */
    readonly sites: readonly string[];
    /** Admissible physical machines. Null means no explicit machine restriction. */
    readonly machines: readonly string[] | null;
    /** Admissible placement nodes. Null means no explicit node restriction. */
    readonly nodes: readonly string[] | null;
    /** Additional exact placement labels required by the upstream grant. */
    readonly labels: Readonly<Record<string, string>>;
    /** Verified platform capabilities required by the upstream grant. */
    readonly capabilities: readonly string[];
    /** Isolation required by this contract. */
    readonly isolation: AcceptedAcquireRequest["resources"]["isolation"];
    /** Scratch enforcement required by this contract. */
    readonly scratchEnforcement: AcceptedAcquireRequest["resources"]["scratchEnforcement"];
    /** Registered tool payload and write mode granted upstream. */
    readonly toolDisk?: NonNullable<AcceptedAcquireRequest["resources"]["toolDisk"]>;
    /** Number of persistent mounts reserved for this environment. */
    readonly storageMounts: number;
    /** Number of accelerator requests bound to the original environment. */
    readonly acceleratorRequests: number;
}

/** The resource envelope granted by one ordinary Hitchlet Ticket. */
export interface LeaseContractScope
{
    /** Original Hitchlet Ticket that controls access to the environment. */
    readonly ticketId: string;
    /** Frozen CPU request in millicores. */
    readonly cpuMillis: number;
    /** Optional CPU ceiling authorized for a single descendant. */
    readonly cpuLimitMillis?: number;
    /** Total memory that may be committed within this grant. */
    readonly memoryMiB: number;
    /** Frozen scratch request in MiB. */
    readonly scratchMiB: number;
    /** Original application constraints retained for delegation. */
    readonly placement?: LeaseContractPlacement;
}

/**
 * Captures the admitted envelope used by the Foundation contract.
 * @param ticketId - Original Ticket identity.
 * @param contract - Request already normalized against the recipient's admission.
 * @param networkRevisionId - Immutable network revision frozen by admission.
 * @returns The contract scope without credentials or private storage details.
 */
export function leaseContractScopeFor(
    ticketId: string,
    contract: AcceptedTicketApplication,
    networkRevisionId: string,
): LeaseContractScope
{
    return {
        ticketId,
        ...contract.resources.request,
        memoryMiB: contract.resources.memoryCeilingMiB ?? contract.resources.request.memoryMiB,
        ...(contract.resources.limit.cpuMillis === contract.resources.request.cpuMillis
            ? {} : { cpuLimitMillis: contract.resources.limit.cpuMillis }),
        placement: {
            imageVersionId: contract.image.versionId,
            networkRevisionId,
            kind: contract.kind,
            accessProtocol: contract.access.protocol,
            guestOs: contract.guestOs ?? null,
            architectures: [...contract.allowedArchitectures],
            providers: [...contract.allowedProviders],
            sites: [...contract.siteIds],
            machines: contract.allowedMachineIds === undefined ? null : [...contract.allowedMachineIds],
            nodes: contract.allowedNodeIds === undefined ? null : [...contract.allowedNodeIds],
            labels: { ...contract.requiredLabels },
            capabilities: [...contract.requiredCapabilities],
            isolation: contract.resources.isolation,
            scratchEnforcement: contract.resources.scratchEnforcement,
            ...(contract.resources.toolDisk ? {toolDisk: contract.resources.toolDisk} : {}),
            storageMounts: contract.storage.length,
            acceleratorRequests: contract.resources.accelerators.length,
        },
    };
}

/** Holds the original queued contract and any later external intent or proof. */
export type HitchletLeaseContract = Ticket<LeaseContractScope, LeaseContractEvidence>;

/** Stable participant that issues Hitchlet resource contracts. */
export const leaseContractControllerParty: string = "hitchlet:controller";
/** Stable participant that reports verified evidence from resource execution. */
export const leaseContractExecutionParty: string = "hitchlet:verified-execution";

/**
 * Compares the persistent allocation identity of two operation references.
 * @param left - First operation reference.
 * @param right - Second operation reference.
 * @returns Whether both references belong to the same allocation and lease.
 */
function sameAllocation(left: LeaseContractEvidence, right: LeaseContractEvidence): boolean
{
    return left.ticketId === right.ticketId && left.allocationId === right.allocationId
        && left.leaseId === right.leaseId && left.generation === right.generation;
}

/**
 * Checks that the Controller is vouching for a physical intent or cleanup fact.
 * @param ticket - Target contract in the current ledger revision.
 * @param kind - Purpose that Foundation is verifying.
 * @param evidence - References read from or committed with the physical allocation.
 * @param context - Authenticated participant and current contract relations.
 * @returns Whether this fact is sufficient for the requested transition.
 */
function validateEvidence(
    ticket: HitchletLeaseContract,
    kind: TicketEvidenceKind,
    evidence: LeaseContractEvidence,
    context: TicketPolicyContext<LeaseContractScope, LeaseContractEvidence>,
): boolean
{
    if (kind === TicketEvidenceKind.FulfillmentStarted)
    {
        return context.actorId === leaseContractExecutionParty && evidence.kind === LeaseContractEvidenceKind.Provision
            && evidence.ticketId === ticket.terms.scope.ticketId;
    }
    if (kind === TicketEvidenceKind.RecallConfirmed)
    {
        const provision: LeaseContractEvidence | undefined = ticket.fulfillment?.evidence;
        return context.actorId === leaseContractExecutionParty && evidence.kind === LeaseContractEvidenceKind.Cleanup
            && provision !== undefined && sameAllocation(provision, evidence)
            && evidence.controlVersion > provision.controlVersion;
    }
    if (kind === TicketEvidenceKind.ReturnAccepted)
    {
        const confirmation: LeaseContractEvidence | undefined = ticket.recall?.confirmation?.evidence;
        return confirmation !== undefined
            && sameAllocation(confirmation, evidence) && confirmation.operationId === evidence.operationId
            && confirmation.controlVersion === evidence.controlVersion && confirmation.kind === evidence.kind;
    }
    return false;
}

/** Keys counted across unsettled sibling grants. */
const delegatedAmounts: readonly ("cpuMillis" | "memoryMiB" | "scratchMiB")[] = ["cpuMillis", "memoryMiB", "scratchMiB"];

/**
 * Checks that an amount can participate in integer budget accounting.
 * @param amount - A capacity amount from one Foundation scope.
 * @returns Whether subtracting it from the remaining budget is well-defined.
 */
function validAmount(amount: number): boolean
{
    return Number.isSafeInteger(amount) && amount >= 0;
}

/**
 * Checks that a downstream allowed set fits inside the upstream allowed set.
 * @param child - Allowed values on the proposed child, or unrestricted.
 * @param parent - Allowed values on the parent, or unrestricted.
 * @returns Whether the child retains the restriction when the parent has one.
 */
function restricts(child: readonly string[] | null, parent: readonly string[] | null): boolean
{
    if (parent === null)
    {
        return true;
    }
    if (child === null || child.length === 0)
    {
        return false;
    }
    for (const value of child)
    {
        if (!parent.includes(value))
        {
            return false;
        }
    }
    return true;
}

/**
 * Checks that a proposed placement only uses privileges available upstream.
 * @param parent - Frozen upstream placement constraints, when recorded.
 * @param child - Placement of a proposed child pool reservation.
 * @returns Whether the child fits the original placement.
 */
function placementWithin(
    parent: LeaseContractPlacement | undefined,
    child: LeaseContractPlacement | undefined,
): boolean
{
    if (child === undefined)
    {
        return parent === undefined;
    }
    // Persistent mounts and accelerator identities are bound to the original
    // environment. Child environments are provisioned without those attachments.
    if (child.storageMounts !== 0 || child.acceleratorRequests !== 0)
    {
        return false;
    }
    if (parent === undefined)
    {
        return child.toolDisk === undefined;
    }
    const grantedJunctions: ReadonlySet<string> = new Set<string>(parent.toolDisk?.workspaceJunctions?.map(
        (path: string): string => path.toLowerCase(),
    ));
    if (
        (child.toolDisk !== undefined && (
            child.toolDisk.digest !== parent.toolDisk?.digest ||
            child.toolDisk.mode !== parent.toolDisk.mode ||
            child.toolDisk.workspaceJunctions?.some((path: string): boolean => !grantedJunctions.has(path.toLowerCase()))
        )) ||
        child.imageVersionId !== parent.imageVersionId ||
        child.networkRevisionId !== parent.networkRevisionId ||
        child.kind !== parent.kind ||
        (child.accessProtocol !== "none" && child.accessProtocol !== parent.accessProtocol) ||
        (parent.guestOs !== null && child.guestOs !== parent.guestOs) ||
        child.isolation !== parent.isolation ||
        (parent.scratchEnforcement !== "best_effort" && child.scratchEnforcement !== parent.scratchEnforcement) ||
        !restricts(child.architectures, parent.architectures) ||
        !restricts(child.providers, parent.providers) ||
        !restricts(child.sites, parent.sites.length === 0 ? null : parent.sites) ||
        !restricts(child.machines, parent.machines) ||
        !restricts(child.nodes, parent.nodes)
    )
    {
        return false;
    }
    for (const [label, value] of Object.entries(parent.labels))
    {
        if (!Object.hasOwn(child.labels, label) || child.labels[label] !== value)
        {
            return false;
        }
    }
    for (const capability of parent.capabilities)
    {
        if (!child.capabilities.includes(capability))
        {
            return false;
        }
    }
    return true;
}

/**
 * Debits a proposed grant and all still-open direct siblings from the parent envelope.
 * @param parent - Active upstream contract and its original grant.
 * @param offer - Child grant signed by the parent holder.
 * @param siblings - The other live direct children from the same Foundation ledger revision.
 * @returns Whether the ledger may append the child offer.
 */
function allowsDelegation(
    parent: HitchletLeaseContract,
    offer: OfferTicketCommand<LeaseContractScope>,
    siblings: readonly HitchletLeaseContract[],
): boolean
{
    const upstream: LeaseContractScope = parent.terms.scope;
    const proposed: LeaseContractScope = offer.terms.scope;
    const expiresAt: number | null = offer.terms.expiresAt;
    if (
        proposed.ticketId !== offer.ticketId ||
        expiresAt === null ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt < 0 ||
        !placementWithin(upstream.placement, proposed.placement) ||
        (proposed.cpuLimitMillis ?? proposed.cpuMillis) > (upstream.cpuLimitMillis ?? upstream.cpuMillis)
    )
    {
        return false;
    }
    for (const key of delegatedAmounts)
    {
        let remaining: number = upstream[key];
        if (!validAmount(remaining) || !validAmount(proposed[key]) || proposed[key] > remaining)
        {
            return false;
        }
        remaining -= proposed[key];
        for (const sibling of siblings)
        {
            const amount: number = sibling.terms.scope[key];
            if (!validAmount(amount) || amount > remaining)
            {
                return false;
            }
            remaining -= amount;
        }
    }
    return true;
}

/** Evidence rules for ordinary Hitchlet resource contracts, independent of their storage. */
export const leaseContractPolicy: Readonly<ITicketPolicy<LeaseContractScope, LeaseContractEvidence>> = Object.freeze({
    /**
     * Allows only Controller-verified resource operations to report external facts.
     * @param _ticket - Target contract.
     * @param _kind - Resource fact being reported.
     * @param actorId - Resolved participant for the report.
     * @returns Whether this participant is the resource proof reporter.
     */
    canReport(_ticket: HitchletLeaseContract, _kind: TicketEvidenceKind, actorId: string): boolean
    {
        return actorId === leaseContractExecutionParty;
    },
    canDelegate: allowsDelegation,
    validateEvidence,
});
