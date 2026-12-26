import type {
    AcceptedAcquireRequest,
    ExactAcquireRequest,
    Architecture,
    ResourceContract,
    ResourceKind,
} from "@hitchlet/contracts";
import { AdmissionLimitError, type AdmissionLimit } from "@hitchlet/contracts/application-errors";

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
    /** Default initial lease interval for applications without a TTL preference. */
    readonly defaultTtlSeconds?: number;
    /** Default retention horizon from the policy when the caller omits it. */
    readonly defaultLifetimeSeconds?: number;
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
export function normalizeAcquireRequest(request: ExactAcquireRequest, context: AcquireNormalizationContext): AcceptedAcquireRequest
{
    const kind: ResourceKind = request.kind ?? "container";
    const architectures: Architecture[] = intersection(
        request.allowedArchitectures ?? context.authorizedArchitectures,
        context.authorizedArchitectures,
    );
    const eligibleProviders: readonly string[] = request.resources.toolDisk
        ? context.authorizedProviders.filter((provider: string): boolean => provider === "hyperv")
        : context.authorizedProviders;
    const providers: string[] = intersection(
        request.allowedProviders ?? context.authorizedProviders,
        eligibleProviders,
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

    const source: ExactAcquireRequest["resources"] = request.resources;
    if (source.toolDisk && (kind !== "vm" || (request.guestOs && request.guestOs !== "windows")))
    {
        throw new NoMatchingEnvironmentError();
    }
    for (const key of ["cpuMillis", "memoryMiB", "scratchMiB"] as const)
    {
        if (source[key] > context.resourceMaximums[key])
        {
            throw new AdmissionLimitError({
                field: `resources.${key}`,
                reason: "above_maximum",
                requested: source[key],
                limit: context.resourceMaximums[key],
            });
        }
    }

    const executionCaps: ResourceContract["limit"] | undefined = source.limits;
    if (executionCaps && (source.cpuLimitMillis !== undefined || source.memoryLimitMiB !== undefined))
    {
        throw new RangeError("Choose either explicit execution caps or flat resource limits");
    }
    if (executionCaps)
    {
        checkExecutionCaps(executionCaps);
    }
    const cpuLimit: number = source.cpuLimitMillis ?? executionCaps?.cpuMillis ?? source.cpuMillis;
    const memoryCeiling: number = source.memoryLimitMiB ?? source.memoryMiB;
    if (cpuLimit < source.cpuMillis)
    {
        throw new AdmissionLimitError({
            field: "resources.cpuLimitMillis", reason: "below_initial_request", requested: cpuLimit, limit: source.cpuMillis,
        });
    }
    if (memoryCeiling < source.memoryMiB)
    {
        throw new AdmissionLimitError({
            field: "resources.memoryLimitMiB", reason: "below_initial_request", requested: memoryCeiling, limit: source.memoryMiB,
        });
    }
    if (memoryCeiling > context.resourceMaximums.memoryMiB)
    {
        throw new AdmissionLimitError({
            field: "resources.memoryLimitMiB", reason: "above_maximum", requested: memoryCeiling, limit: context.resourceMaximums.memoryMiB,
        });
    }
    const elastic: boolean = !executionCaps && (cpuLimit !== source.cpuMillis || memoryCeiling !== source.memoryMiB);
    if (elastic && (kind !== "container" || !providers.includes("docker")))
    {
        throw new NoMatchingEnvironmentError();
    }

    const lease: ExactAcquireRequest["lease"] = request.lease;
    const maximumLifetimeSeconds: number = boundedSeconds(
        lease?.maximumLifetimeSeconds,
        context.defaultLifetimeSeconds ?? 86_400,
        context.maximumLifetimeSeconds,
        "lease.maximumLifetimeSeconds",
    );
    const maximumTtlSeconds: number = Math.min(
        context.maximumTtlSeconds,
        maximumLifetimeSeconds,
    );
    const resources: ResourceContract = {
        request: {
            cpuMillis: source.cpuMillis,
            memoryMiB: source.memoryMiB,
            scratchMiB: source.scratchMiB,
        },
        limit: executionCaps ? { ...executionCaps } : {
            cpuMillis: cpuLimit,
            memoryMiB: source.memoryMiB,
            scratchMiB: source.scratchMiB,
        },
        ...(memoryCeiling === source.memoryMiB ? {} : { memoryCeilingMiB: memoryCeiling }),
        ...(source.toolDisk ? { toolDisk: { ...source.toolDisk } } : {}),
        scratchEnforcement: source.scratchEnforcement ?? "best_effort",
        isolation: source.isolation ?? (kind === "container" ? "shared_kernel" : "virtual_machine"),
        accelerators: (source.accelerators ?? []).map(copyAccelerator),
    };
    const defaultQueueTimeout: number | null = context.defaultQueueTimeoutSeconds ?? null;
    const queueTimeout: number | null = lease?.queueTimeoutSeconds ?? defaultQueueTimeout;
    const acceptedLease: AcceptedAcquireRequest["lease"] = {
        maximumLifetimeSeconds,
        requestedSeconds: boundedSeconds(lease?.requestedSeconds, context.defaultTtlSeconds ?? 900, maximumTtlSeconds, "lease.requestedSeconds"),
        queueTimeoutSeconds: queueTimeout === null
            ? null
            : boundedSeconds(lease?.queueTimeoutSeconds, queueTimeout, context.queueTimeoutSeconds ?? 86_400, "lease.queueTimeoutSeconds"),
        provisioningTimeoutSeconds: lease?.provisioningTimeoutSeconds === undefined
            ? context.provisioningTimeoutSeconds ?? null
            : boundedSeconds(lease.provisioningTimeoutSeconds, lease.provisioningTimeoutSeconds, context.provisioningTimeoutSeconds ?? 86_400, "lease.provisioningTimeoutSeconds"),
        expiryPolicyId: lease?.expiryPolicyId ?? context.defaultExpiryPolicyId,
        maximumTtlSeconds,
    };
    return {
        image: { versionId: context.resolvedImageVersionId },
        resources,
        networkProfileId: request.networkProfileId,
        kind,
        ...(source.toolDisk ? { guestOs: "windows" as const } : request.guestOs ? { guestOs: request.guestOs } : {}),
        allowedArchitectures: nonEmpty(architectures),
        allowedProviders: nonEmpty(elastic ? ["docker"] : providers),
        locality: request.locality ?? "local_only",
        siteIds: sites,
        allowedMachineIds: nonEmpty(machines),
        allowedNodeIds: nonEmpty(nodes),
        requiredLabels: { ...(request.requiredLabels ?? {}) },
        requiredCapabilities: [...(request.requiredCapabilities ?? [])],
        ...(request.capabilityQuery ? { capabilityQuery: request.capabilityQuery } : {}),
        ...(request.startupTools === undefined ? {} : { startupTools: [...request.startupTools] }),
        storage: (request.storage ?? []).map(copyStorageRequest),
        access: request.access === undefined ? { protocol: "ssh" } : { ...request.access },
        lease: acceptedLease,
        labels: { ...(request.labels ?? {}) },
        ...(request.clientRef === undefined ? {} : { clientRef: request.clientRef }),
    };

    /**
     * Checks explicit execution caps against the reservation and consumer quota.
     * @param limits - Execution caps supplied together in resources.limits.
     */
    function checkExecutionCaps(limits: ResourceContract["limit"]): void
    {
        for (const key of ["cpuMillis", "memoryMiB", "scratchMiB"] as const)
        {
            if (limits[key] < source[key])
            {
                throw new RangeError(`${key} limit must cover the reservation`);
            }
            if (limits[key] > context.resourceMaximums[key])
            {
                throw new RangeError(`${key} exceeds the authorized maximum`);
            }
        }
        if (limits.scratchMiB !== source.scratchMiB)
        {
            throw new RangeError("scratchMiB limit must equal the reservation");
        }
        if (kind === "vm" && (limits.cpuMillis !== source.cpuMillis || limits.memoryMiB !== source.memoryMiB))
        {
            throw new RangeError("Virtual machine limits must equal the reservation");
        }
    }
}

/**
 * Applies the ceiling to a default and checks an explicit duration.
 * @param explicit - Consumer-selected seconds, if supplied.
 * @param fallback - Default duration in seconds.
 * @param maximum - Authorized ceiling in seconds.
 * @param field - Duration field used in a rejection message.
 * @returns The accepted duration in seconds.
 */
function boundedSeconds(explicit: number | undefined, fallback: number, maximum: number, field: Extract<AdmissionLimit["field"], `lease.${string}`>): number
{
    if (explicit !== undefined && explicit > maximum)
    {
        throw new AdmissionLimitError({ field, reason: "above_maximum", requested: explicit, limit: maximum });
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
function copyStorageRequest(item: NonNullable<ExactAcquireRequest["storage"]>[number]): NonNullable<ExactAcquireRequest["storage"]>[number]
{
    return { ...item };
}
