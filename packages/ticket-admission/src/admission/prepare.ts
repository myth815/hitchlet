import type { WorkspaceSelection } from "@hitchlet/contracts";
import type { WorkspaceAdmission } from "@hitchlet/contracts/ticket-admission";
import { createHash } from "node:crypto";
import {
    AcceptedAcquireRequestSchema,
    type AcceptedAcquireRequest,
    type AcquireRequest,
    type ExactAcquireRequest,
    type ManagedNetworkSelection,
} from "@hitchlet/contracts";
import type {
    AdmissionCommitFacts,
    AdmissionFactsPort,
    ConsumerAdmissionFacts,
    DirectoryAdmissionFact,
    EnvironmentChoice,
    ImageAdmissionFacts,
    NetworkAdmission,
    NetworkAdmissionFacts,
    NetworkDenyAdmissionFacts,
    PreparedAdmission,
    StorageAdmissionFacts,
} from "@hitchlet/contracts/ticket-admission";
import type { EngineStorageRevision } from "@hitchlet/contracts/admin";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import type { EnvironmentDisks } from "@hitchlet/scheduling";
import {
    freezeNetworkGrant,
    type NetworkGrantInput,
    UnsupportedNetworkDestinationError,
} from "@hitchlet/resources/network";
import {
    freezeStorageGrant,
    frozenStorageBindings,
    type StorageGrantSelection,
} from "@hitchlet/resources/storage";
import {
    normalizeAcquireRequest,
    NoMatchingEnvironmentError,
} from "../policy/admission.js";

/** Requests that let admission choose the published artifact or resolve a saved system. */
export type EnvironmentApplication = Exclude<AcquireRequest, ExactAcquireRequest>;

/** Policy defaults and IDs supplied by application composition. */
export interface AdmissionPreparationOptions
{
    /**
     * Reads the current time for the accepted snapshot.
     * @returns Current Unix time in milliseconds.
     */
    readonly now: () => number;
    /**
     * Generates identities for admission-owned records.
     * @returns A new identity.
     */
    readonly id: () => string;
    /**
     * Resolves a selected mother release or a workspace owned by the consumer.
     * @param consumerId - Authenticated workspace consumer.
     * @param selection - New or restore request.
     * @returns The storage facts to freeze with the Ticket.
     */
    readonly selectWorkspace?: (consumerId: string, selection: WorkspaceSelection) => Promise<WorkspaceAdmission>;
    /**
     * Reads the applicant's saved versions under Storage authority.
     * @param consumerId - Authenticated owner or authorized version reader.
     * @param request - Validated original application.
     * @returns The immutable saved system and slots, if applicable.
     */
    readonly resolveEnvironmentDisks?: (consumerId: string, request: EnvironmentApplication) => Promise<EnvironmentDisks | undefined>;
    /**
     * Resolves a managed network the authenticated consumer may use.
     * @param consumerId - Authenticated applicant.
     * @param selection - Explicit choice or automatic allocation when supported.
     * @returns The access and node scope used in the single Ticket commitment.
     */
    readonly selectManagedNetwork?: (consumerId: string, selection?: ManagedNetworkSelection) => Promise<NetworkAdmission | undefined>;

    /** Optional installation ceiling for waiting in the queue. */
    readonly queueTimeoutSeconds?: number;
    /** Optional installation ceiling for preparing an environment. */
    readonly provisioningTimeoutSeconds?: number;
}

/** Automatic membership must not remove otherwise eligible placements. */
export interface NetworkIntent
{
    /** Gateway and identity shared across candidate assessments. */
    readonly plan: NetworkAdmission;
    /** An explicit choice must never fall back to a plain profile. */
    readonly required: boolean;
}

/**
 * Resolve one network intent per application, before evaluating placements.
 * @param options - Installed admission capabilities.
 * @param consumerId - Authenticated applicant.
 * @param selection - Optional project choice.
 * @returns Frozen gateway scope, absent on installations without managed networking.
 */
export async function selectNetwork(
    options: AdmissionPreparationOptions,
    consumerId: string,
    selection?: ManagedNetworkSelection,
): Promise<NetworkIntent | undefined>
{
    const network: NetworkAdmission | undefined = await options.selectManagedNetwork?.(consumerId, selection);
    if (selection && !network)
    {
        throw new ApplicationError("environment_unsupported");
    }
    return network ? { plan: network, required: selection !== undefined } : undefined;
}

/**
 * Resolves current authorization and freezes an accepted application snapshot.
 * @param consumerId - Authenticated consumer making the application.
 * @param request - Consumer request already validated by the caller.
 * @param facts - Current authorization and inventory facts.
 * @param options - Policy defaults and identity sources.
 * @param platform - Platform selected for an environment preference, when present.
 * @param intent - Authenticated network choice and applicability.
 * @param workspace - Optional owned work disk to reserve.
 * @param environmentDisks - Storage versions and full content closure selected for the request.
 * @param application - Original consumer intent before placement resolves resource preferences.
 * @returns The prepared application snapshot for atomic persistence.
 */
export async function prepareAdmission(
    consumerId: string,
    request: ExactAcquireRequest,
    facts: AdmissionFactsPort,
    options: AdmissionPreparationOptions,
    platform?: Pick<EnvironmentChoice, "kind" | "os">,
    intent?: NetworkIntent,
    workspace?: WorkspaceAdmission,
    environmentDisks?: EnvironmentDisks,
    application: AcquireRequest = request,
): Promise<PreparedAdmission>
{
    const consumer: ConsumerAdmissionFacts | undefined = await facts.consumer(consumerId);
    if (!consumer?.active)
    {
        throw new ApplicationError("not_found");
    }
    const auth: Record<string, unknown> = record(consumer.authorization, "consumer authorization");
    const quota: Record<string, unknown> = record(consumer.quota, "consumer quota");
    const maximums: Record<string, unknown> = record(quota.maxResources, "consumer resource maximums");
    const cpuMillis: number = positiveInteger(maximums.cpuMillis, "maxResources.cpuMillis");
    const memoryMiB: number = positiveInteger(maximums.memoryMiB, "maxResources.memoryMiB");
    const scratchMiB: number = nonNegativeInteger(maximums.scratchMiB, "maxResources.scratchMiB");
    const versionId: string = await resolveImage(consumerId, request, auth, facts);
    const checkout: unknown = "checkout" in application ? application.checkout : undefined;
    if (checkout && typeof checkout === "object" && "mode" in checkout && checkout.mode !== "new" &&
        environmentDisks?.system.imageVersionId !== versionId)
    {
        throw new ApplicationError("environment_unsupported");
    }
    const networkProfileId: string = request.networkProfileId;
    if (!permits(auth.networkProfileIds, networkProfileId))
    {
        throw new RangeError("Network profile is not authorized");
    }
    const network: NetworkAdmissionFacts | undefined = await facts.networkRevision(networkProfileId);
    if (!network)
    {
        throw new RangeError("Network profile is unavailable");
    }
    const serviceNodes: readonly string[] | undefined = request.projectServices ? intent?.plan.serviceNodeIds : undefined;
    const policy: Record<string, unknown> = record(network.policy, "network policy");
    if (request.projectServices && (!serviceNodes?.length || request.kind === "vm" ||
        request.access?.protocol !== "none" || request.startupTools?.length || policy.dockerMode === "bridge" ||
        policy.ipv6 !== "disabled" || !Array.isArray(policy.allowedEgress) || policy.allowedEgress.length))
    {
        throw new ApplicationError("environment_unsupported");
    }
    const exitName: unknown = record(network.policy, "network policy").exit;
    const exits: NetworkAdmission["exits"] = intent?.plan.exits;
    const exit: NonNullable<NetworkAdmission["exits"]>[string] | undefined =
        typeof exitName === "string" && exits && Object.hasOwn(exits, exitName) ? exits[exitName] : undefined;
    if (exitName !== undefined && (!exit?.fingerprint || request.kind === "vm" || request.access?.protocol !== "none" ||
        (request.guestOs && request.guestOs !== "linux") || request.startupTools?.length))
    {
        throw new ApplicationError("environment_unsupported");
    }
    const storageGrants: StorageGrantSelection[] = [];
    for (const item of request.storage ?? [])
    {
        if (!permits(auth.storageProfileIds, item.storageProfileId))
        {
            throw new RangeError("Storage profile is not authorized");
        }
        const revision: StorageAdmissionFacts | undefined = await facts.storageRevision(item.storageProfileId);
        storageGrants.push(
            freezeStorageGrant(
                item,
                revision
                    ? {
                        revisionId: revision.revisionId,
                        protocol: revision.protocol,
                        configuration: revision.configuration,
                        secretVersionRef: revision.secretVersionRef,
                    }
                    : undefined,
                options.id,
            ),
        );
    }
    const maxQueued: number | null =
        quota.maxQueuedTickets === null
            ? null
            : nonNegativeInteger(quota.maxQueuedTickets, "maxQueuedTickets");
    const defaultQueueTimeoutSeconds: number | null =
        quota.defaultQueueTimeoutSeconds == null
            ? null
            : positiveInteger(quota.defaultQueueTimeoutSeconds, "defaultQueueTimeoutSeconds");
    const maxTtl: number = positiveInteger(quota.maxLeaseTtlSeconds, "maxLeaseTtlSeconds");
    const maxLifetime: number = positiveInteger(quota.maxLifetimeSeconds, "maxLifetimeSeconds");
    const nodeIds: string[] | undefined = auth.nodeIds === "all" ? undefined : stringList(auth.nodeIds);
    if (nodeIds && !nodeIds.length)
    {
        throw new RangeError("Consumer has no authorized nodes");
    }
    const guest: boolean = request.kind === "vm" && !!intent && !environmentDisks && !checkout;
    if (guest && (!intent?.required || policy.tartMode === "isolated" ||
        (request.access && request.access.protocol !== "ssh") ||
        (request.guestOs && request.guestOs !== "linux") || (platform && platform.os !== "linux")))
    {
        throw new ApplicationError("environment_unsupported");
    }
    const directory: readonly DirectoryAdmissionFact[] = (await facts.authorizedDirectory(
        versionId,
        nodeIds,
        guest ? { kind: "vm", os: "linux" } : platform,
    )).filter((entry: DirectoryAdmissionFact): boolean => !guest ||
        (entry.provider === "tart" && entry.architecture === "arm64" && !!intent?.plan.guestNodeIds?.includes(entry.nodeId)) ||
        (entry.provider === "hyperv" && entry.architecture === "amd64" && !!intent?.plan.hypervGuestNodeIds?.includes(entry.nodeId)));

    // A designated exit needs project transport even for an automatic membership.
    const requiredNetwork: NetworkAdmission | undefined = intent?.required || exit || serviceNodes ? intent?.plan : undefined;
    const authorizedNodes: string[] = uniqueDirectoryValues(directory, "nodeId").filter(
        (id: string): boolean => (!requiredNetwork || requiredNetwork.nodeIds.includes(id)) && (!exit || exit.nodeIds.includes(id)) &&
            (!serviceNodes || serviceNodes.includes(id)),
    );
    if (!authorizedNodes.length)
    {
        if (requiredNetwork)
        {
            throw new ApplicationError("environment_unsupported");
        }
        throw new RangeError("No authorized node can run this image version");
    }
    const explicitPolicy: string | undefined =
        request.lease?.expiryPolicyId ??
        (typeof quota.defaultExpiryPolicyId === "string"
            ? quota.defaultExpiryPolicyId
            : undefined);
    const lifecycleId: string | undefined = await facts.lifecyclePolicy(explicitPolicy);
    if (!lifecycleId)
    {
        throw new Error("No lifecycle expiry policy is configured");
    }
    const now: number = options.now();
    let normalized: AcceptedAcquireRequest;
    try
    {
        normalized = normalizeAcquireRequest(guest ? { ...request, guestOs: "linux" } : request, {
            resolvedImageVersionId: versionId,
            authorizedArchitectures: uniqueDirectoryValues(directory, "architecture") as ("amd64" | "arm64")[],
            authorizedProviders: uniqueDirectoryValues(directory, "provider"),
            authorizedSiteIds: uniqueDirectoryValues(directory, "siteId"),
            authorizedMachineIds: uniqueDirectoryValues(directory, "machineId"),
            authorizedNodeIds: authorizedNodes,
            resourceMaximums: { cpuMillis, memoryMiB, scratchMiB },
            maximumTtlSeconds: maxTtl,
            ...(platform ? { defaultTtlSeconds: maxTtl, defaultLifetimeSeconds: maxLifetime } : {}),
            maximumLifetimeSeconds: maxLifetime,
            defaultQueueTimeoutSeconds,
            ...(options.queueTimeoutSeconds === undefined
                ? {}
                : { queueTimeoutSeconds: options.queueTimeoutSeconds }),
            ...(options.provisioningTimeoutSeconds === undefined
                ? {}
                : { provisioningTimeoutSeconds: options.provisioningTimeoutSeconds }),
            defaultExpiryPolicyId: lifecycleId,
        });
    }
    catch (error: unknown)
    {
        if (error instanceof NoMatchingEnvironmentError)
        {
            throw new ApplicationError("environment_unsupported");
        }
        throw error;
    }
    const managedNetwork: NetworkAdmission | undefined = intent &&
        (requiredNetwork || normalized.allowedNodeIds?.every((id: string): boolean => intent.plan.nodeIds.includes(id)))
        ? intent.plan
        : undefined;
    const contract: ReturnType<typeof AcceptedAcquireRequestSchema.parse> = AcceptedAcquireRequestSchema.parse({
        ...normalized,
        ...(checkout === undefined ? {} : { checkout }),
        ...("restoreExecution" in application ? { restoreExecution: application.restoreExecution } : {}),
        ...("retention" in application ? { retention: application.retention } : {}),
        ...(request.projectServices ? { projectServices: request.projectServices } : {}),
        ...(managedNetwork ? { managedNetwork: { networkId: managedNetwork.networkId } } : {}),
        ...(workspace ? { workspace: { id: workspace.id, versionId: workspace.versionId } } : {}),
        storage: request.storage ?? [],
    });
    const deny: NetworkDenyAdmissionFacts | undefined = await facts.networkDenyBaseline();
    if (!deny)
    {
        throw new Error("No platform network deny baseline is configured");
    }
    const engineStorage: Record<string, EngineStorageRevision> = {};
    for (const entry of directory)
    {
        if (entry.engineStorage && contract.allowedNodeIds?.includes(entry.nodeId))
        {
            engineStorage[entry.nodeId] = entry.engineStorage;
        }
    }
    const selection: Record<string, unknown> = {
        engineStorage,
        ...(exit ? { exitFingerprint: exit.fingerprint } : {}),
        ...(workspace ? { workspace } : {}),
        ...(environmentDisks ? { environmentDisks } : {}),
    };
    const frozen: Record<string, unknown> = {
        ...selection,
        selectionHash: digest(
            stable({
                accepted: contract,
                networkProfileRevisionId: network.revisionId,
                storage: storageGrants.map(storageGrantRevisionId),
                ...selection,
            }),
        ),
        acceptedAt: new Date(now).toISOString(),
        storage: frozenStorageBindings(storageGrants),
        network: freezeNetwork({
            kind: contract.kind,
            networkRevisionId: network.revisionId,
            policy: network.policy,
            ...(managedNetwork ? { managedNetwork } : {}),
            denyRevisionId: deny.revisionId,
            denyRules: deny.rules,
            nextGrantId: options.id,
        }),
    };
    return {
        contract,
        ...(managedNetwork ? { managedNetwork } : {}),
        ...(workspace ? { workspace } : {}),
        versionId,
        networkRevisionId: network.revisionId,
        frozen,
        observedAtMs: now,
        commitFacts: {
            consumerId,
            consumerVersion: consumer.version,
            maxQueued,
            quotaSnapshot: consumer.quota,
            networkProfileId,
            denyRevisionId: deny.revisionId,
            storageGrants,
            ...((platform || request.lease?.maximumLifetimeSeconds !== undefined) &&
            contract.lease.maximumLifetimeSeconds > contract.lease.requestedSeconds
                ? {
                    automaticLeaseHorizonSeconds: contract.lease.maximumLifetimeSeconds,
                }
                : {}),
        } satisfies AdmissionCommitFacts,
    };
}

/**
 * Resolves and authorizes the exact published image version for an application.
 * @param consumerId - Authenticated consumer making the application.
 * @param request - Consumer request containing the image selector.
 * @param auth - Consumer authorization facts.
 * @param facts - Current image publication and alias facts.
 * @returns The authorized published image version ID.
 */
async function resolveImage(
    consumerId: string,
    request: ExactAcquireRequest,
    auth: Record<string, unknown>,
    facts: AdmissionFactsPort,
): Promise<string>
{
    const image: ExactAcquireRequest["image"] = request.image;
    let versionId: string;
    if ("versionId" in image)
    {
        versionId = image.versionId;
    }
    else
    {
        if (!permits(auth.imageIds, image.imageId))
        {
            throw new RangeError("Image is not authorized");
        }
        const alias: string | undefined = await facts.imageAlias(image.imageId, image.alias);
        if (!alias)
        {
            throw new RangeError("Image alias is not published");
        }
        versionId = alias;
    }
    const version: ImageAdmissionFacts | undefined = await facts.imageVersion(versionId);
    if (
        !version ||
        version.status !== "published" ||
        version.imageStatus !== "active" ||
        !permits(auth.imageIds, version.imageId) ||
        (version.ownerConsumerId && version.ownerConsumerId !== consumerId)
    )
    {
        throw new RangeError("Image version is unavailable or unauthorized");
    }
    return versionId;
}

/**
 * Freezes the authorized network policy grant for the accepted snapshot.
 * @param input - Authorized network revision, policy and deny baseline.
 * @returns The frozen network grant.
 */
function freezeNetwork(input: NetworkGrantInput): ReturnType<typeof freezeNetworkGrant>
{
    try
    {
        return freezeNetworkGrant(input);
    }
    catch (error: unknown)
    {
        if (error instanceof UnsupportedNetworkDestinationError)
        {
            throw new ApplicationError("environment_unsupported");
        }
        throw error;
    }
}

/**
 * Validates that a parsed value is a JSON object.
 * @param value - Parsed field or object to check.
 * @param name - Field named in an invalid value error.
 * @returns The object's fields.
 */
function record(value: unknown, name: string): Record<string, unknown>
{
    if (typeof value !== "object" || value === null || Array.isArray(value))
    {
        throw new Error(`Invalid ${name}`);
    }
    return value as Record<string, unknown>;
}

/**
 * Checks whether an authorization scope allows a requested value.
 * @param scope - Authorized values or the wildcard marker.
 * @param value - Requested identifier.
 * @returns Whether the scope permits the value.
 */
function permits(scope: unknown, value: string): boolean
{
    return scope === "all" || (Array.isArray(scope) && scope.includes(value));
}

/**
 * Reads a unique string list from stored authorization data.
 * @param value - Stored list field.
 * @returns Unique string entries, or an empty list when the shape is invalid.
 */
function stringList(value: unknown): string[]
{
    if (!Array.isArray(value))
    {
        return [];
    }
    const entries: string[] = [];
    for (const entry of value)
    {
        if (typeof entry !== "string")
        {
            return [];
        }
        entries.push(entry);
    }
    return [...new Set<string>(entries)];
}

/**
 * Reads a positive safe integer from stored quota data.
 * @param value - Quota field to validate.
 * @param field - Field named in an invalid value error.
 * @returns The validated number.
 */
function positiveInteger(value: unknown, field: string): number
{
    if (!Number.isSafeInteger(value) || Number(value) <= 0)
    {
        throw new Error(`Invalid ${field}`);
    }
    return Number(value);
}

/**
 * Reads a non-negative safe integer from stored quota data.
 * @param value - Quota field to validate.
 * @param field - Field named in an invalid value error.
 * @returns The validated number.
 */
function nonNegativeInteger(value: unknown, field: string): number
{
    if (!Number.isSafeInteger(value) || Number(value) < 0)
    {
        throw new Error(`Invalid ${field}`);
    }
    return Number(value);
}

/**
 * Reads unique values for one directory field in first-seen order.
 * @param directory - Authorized inventory entries.
 * @param key - Directory field to collect.
 * @returns Unique values for the selected field.
 */
function uniqueDirectoryValues<K extends keyof DirectoryAdmissionFact>(
    directory: readonly DirectoryAdmissionFact[],
    key: K,
): DirectoryAdmissionFact[K][]
{
    const values: Set<DirectoryAdmissionFact[K]> = new Set<DirectoryAdmissionFact[K]>();
    for (const entry of directory)
    {
        values.add(entry[key]);
    }
    return [...values];
}

/**
 * Reads the frozen storage revision identifier for selection hashing.
 * @param grant - Selected storage grant.
 * @returns Its authorized revision identifier.
 */
function storageGrantRevisionId(grant: StorageGrantSelection): string
{
    return grant.revisionId;
}

/**
 * Serializes values with deterministic object key order.
 * @param value - Value to serialize.
 * @returns A stable JSON-like representation.
 */
function stable(value: unknown): string
{
    if (value === null || typeof value !== "object")
    {
        return JSON.stringify(value) ?? "null";
    }
    if (Array.isArray(value))
    {
        return `[${value.map(stable).join(",")}]`;
    }
    const object: Record<string, unknown> = value as Record<string, unknown>;
    const keys: string[] = Object.keys(object).sort();
    const entries: string[] = [];
    for (const key of keys)
    {
        entries.push(`${JSON.stringify(key)}:${stable(object[key])}`);
    }
    return `{${entries.join(",")}}`;
}

/**
 * Computes the lowercase SHA-256 digest of a canonical string.
 * @param value - Canonical string to hash.
 * @returns The lowercase hexadecimal digest.
 */
function digest(value: string): string
{
    return createHash("sha256").update(value).digest("hex");
}
