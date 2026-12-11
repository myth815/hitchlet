import type {
    AcceptedAcquireRequest,
    AcquireRequest,
    Architecture,
    ResourceContract,
    ResourceKind,
} from "@hitchlet/contracts";

/** The requested placement and the authorized directory have no valid intersection. */
export class NoMatchingEnvironmentError extends RangeError
{
    /**
     * Identifies an empty authorized placement without exposing directory details.
     */
    public constructor()
    {
        super("Requested placement scope has no authorized candidates");
    }
}

/** Allowed placement and quotas already resolved by the application. */
export interface AcquireNormalizationContext
{
    /** Published image version ID after alias resolution and authorization. */
    readonly resolvedImageVersionId: string;
    /** All authorized CPU architectures. An empty list grants none. */
    readonly authorizedArchitectures: readonly Architecture[];
    /** All authorized environment providers. An empty list grants none. */
    readonly authorizedProviders: readonly string[];
    /** All authorized sites. An empty list grants none. */
    readonly authorizedSiteIds: readonly string[];
    /** All authorized Machines. An empty list grants none. */
    readonly authorizedMachineIds: readonly string[];
    /** All authorized Nodes. An empty list grants none. */
    readonly authorizedNodeIds: readonly string[];
    /** Consumer's authorized maximum resource amounts. */
    readonly resourceMaximums: ResourceContract["request"];
    /** Maximum seconds allowed for the initial or renewed lease interval. */
    readonly maximumTtlSeconds: number;
    /** Maximum seconds allowed over the lifetime of one lease. */
    readonly maximumLifetimeSeconds: number;
    /** Default queue window for the consumer; null permits waiting without a deadline. */
    readonly defaultQueueTimeoutSeconds?: number | null;
    /** Optional installation ceiling for waiting in the queue. */
    readonly queueTimeoutSeconds?: number;
    /** Optional installation ceiling for preparing an environment. */
    readonly provisioningTimeoutSeconds?: number;
    /** Approved expiry policy used when the original request omitted one. */
    readonly defaultExpiryPolicyId: string;
}

/**
 * Normalizes an application against an already authorized directory and quota.
 * @param request - Consumer input already validated by the caller.
 * @param context - Authorized placement, published image version, and quota.
 * @returns The accepted resource and lease terms to freeze with the Ticket.
 * @throws {NoMatchingEnvironmentError} Any required placement scope is empty.
 * @throws {RangeError} A requested quota exceeds its authorized maximum.
 */
export function normalizeAcquireRequest(request: AcquireRequest, context: AcquireNormalizationContext): AcceptedAcquireRequest
{
    const kind: ResourceKind = request.kind ?? "container";
    const architectures: Architecture[] = intersection(
        request.allowedArchitectures ?? context.authorizedArchitectures,
        context.authorizedArchitectures,
    );
    const providers: string[] = intersection(
        request.allowedProviders ?? context.authorizedProviders,
        context.authorizedProviders,
    );
    const sites: string[] = request.siteIds?.length
        ? intersection(request.siteIds, context.authorizedSiteIds)
        : [...context.authorizedSiteIds];
    const machines: string[] = request.allowedMachineIds
        ? intersection(request.allowedMachineIds, context.authorizedMachineIds)
        : [...context.authorizedMachineIds];
    const nodes: string[] = request.allowedNodeIds
        ? intersection(request.allowedNodeIds, context.authorizedNodeIds)
        : [...context.authorizedNodeIds];
    if (!architectures.length || !providers.length || !sites.length || !machines.length || !nodes.length)
    {
        throw new NoMatchingEnvironmentError();
    }

    const { cpuMillis, memoryMiB, scratchMiB, limits, ...requirements }: AcquireRequest["resources"] = request.resources;
    const reserved: ResourceContract["request"] = { cpuMillis, memoryMiB, scratchMiB };
    const limit: ResourceContract["limit"] = limits ?? reserved;
    for (const key of ["cpuMillis", "memoryMiB", "scratchMiB"] as const)
    {
        if (limit[key] < reserved[key])
        {
            throw new RangeError(`${key} limit must cover the reservation`);
        }
        if (limit[key] > context.resourceMaximums[key])
        {
            throw new RangeError(`${key} exceeds the authorized maximum`);
        }
    }
    if (limit.scratchMiB !== scratchMiB)
    {
        throw new RangeError("scratchMiB limit must equal the reservation");
    }
    if (kind === "vm" && (limit.cpuMillis !== cpuMillis || limit.memoryMiB !== memoryMiB))
    {
        throw new RangeError("Virtual machine limits must equal the reservation");
    }

    const lease: AcquireRequest["lease"] = request.lease;
    const maximumLifetimeSeconds: number = boundedSeconds(
        lease?.maximumLifetimeSeconds,
        86_400,
        context.maximumLifetimeSeconds,
        "maximumLifetimeSeconds",
    );
    const maximumTtlSeconds: number = Math.min(
        context.maximumTtlSeconds,
        maximumLifetimeSeconds,
    );
    const resources: ResourceContract = {
        request: reserved,
        limit: { ...limit },
        scratchEnforcement: requirements.scratchEnforcement ?? "best_effort",
        isolation: requirements.isolation ?? (kind === "container" ? "shared_kernel" : "virtual_machine"),
        accelerators: (requirements.accelerators ?? []).map(copyAccelerator),
    };
    const defaultQueueTimeout: number | null = context.defaultQueueTimeoutSeconds === undefined
        ? 1800
        : context.defaultQueueTimeoutSeconds;
    const queueTimeout: number | null = lease?.queueTimeoutSeconds ?? defaultQueueTimeout;
    const acceptedLease: AcceptedAcquireRequest["lease"] = {
        maximumLifetimeSeconds,
        requestedSeconds: boundedSeconds(lease?.requestedSeconds, 900, maximumTtlSeconds, "requestedSeconds"),
        queueTimeoutSeconds: queueTimeout === null
            ? null
            : boundedSeconds(lease?.queueTimeoutSeconds, queueTimeout, context.queueTimeoutSeconds ?? 86_400, "queueTimeoutSeconds"),
        provisioningTimeoutSeconds: boundedSeconds(lease?.provisioningTimeoutSeconds, 1200, context.provisioningTimeoutSeconds ?? 86_400, "provisioningTimeoutSeconds"),
        expiryPolicyId: lease?.expiryPolicyId ?? context.defaultExpiryPolicyId,
        maximumTtlSeconds,
    };
    return {
        image: { versionId: context.resolvedImageVersionId },
        resources,
        networkProfileId: request.networkProfileId,
        kind,
        ...(request.guestOs ? { guestOs: request.guestOs } : {}),
        allowedArchitectures: nonEmpty(architectures),
        allowedProviders: nonEmpty(providers),
        locality: request.locality ?? "local_only",
        siteIds: sites,
        allowedMachineIds: nonEmpty(machines),
        allowedNodeIds: nonEmpty(nodes),
        requiredLabels: { ...(request.requiredLabels ?? {}) },
        requiredCapabilities: [...(request.requiredCapabilities ?? [])],
        ...(request.startupTools === undefined ? {} : { startupTools: [...request.startupTools] }),
        storage: (request.storage ?? []).map(copyStorageRequest),
        access: request.access === undefined ? { protocol: "ssh" } : { ...request.access },
        lease: acceptedLease,
        labels: { ...(request.labels ?? {}) },
        ...(request.clientRef === undefined ? {} : { clientRef: request.clientRef }),
    };
}

/**
 * Applies the ceiling to a default and checks an explicit duration.
 * @param explicit - Consumer-selected seconds, if supplied.
 * @param fallback - Default duration in seconds.
 * @param maximum - Authorized ceiling in seconds.
 * @param field - Duration field used in a rejection message.
 * @returns The accepted duration in seconds.
 */
function boundedSeconds(explicit: number | undefined, fallback: number, maximum: number, field: string): number
{
    if (explicit !== undefined && explicit > maximum)
    {
        throw new RangeError(`${field} exceeds the authorized maximum`);
    }
    return Math.min(explicit ?? fallback, maximum);
}

/**
 * Narrows a checked placement to the accepted contract's non-empty representation.
 * @param items - Authorized placement entries.
 * @returns A detached, non-empty placement list.
 */
function nonEmpty<T>(items: readonly T[]): [T, ...T[]]
{
    const [first, ...rest]: readonly T[] = items;
    if (first === undefined)
    {
        throw new RangeError("Authorized candidate set is empty");
    }
    return [first, ...rest];
}

/**
 * Keeps only authorized entries in their original requested order.
 * @param requested - The requested entries.
 * @param allowed - The authorized directory entries.
 * @returns Unique requested entries that belong to the authorized directory.
 */
function intersection<T>(requested: readonly T[], allowed: readonly T[]): T[]
{
    const permitted: ReadonlySet<T> = new Set<T>(allowed);
    const selected: Set<T> = new Set<T>();
    for (const entry of requested)
    {
        if (permitted.has(entry))
        {
            selected.add(entry);
        }
    }
    return [...selected];
}

/**
 * Detaches a requested accelerator and its nested feature list from caller data.
 * @param item - Consumer accelerator requirement.
 * @returns The independent requirement frozen into the accepted resources.
 */
function copyAccelerator(item: ResourceContract["accelerators"][number]): ResourceContract["accelerators"][number]
{
    return { ...item, requiredFeatures: [...item.requiredFeatures] };
}

/**
 * Detaches one storage mount request from caller data.
 * @param item - Validated consumer storage request.
 * @returns The independent mount request frozen into the accepted terms.
 */
function copyStorageRequest(item: NonNullable<AcquireRequest["storage"]>[number]): NonNullable<AcquireRequest["storage"]>[number]
{
    return { ...item };
}
