import { resolvedStorageMountSchema, type ResolvedStorageMount } from "@hitchlet/contracts/internal";

export type { ResolvedStorageMount } from "@hitchlet/contracts/internal";

/** Storage protocol supported by a confirmed mount binding. */
export type StorageProtocol = ResolvedStorageMount["protocol"];

/** Mount selection supplied by the resource consumer. */
export interface StorageRequest
{
    /** Identity of the storage profile approved by the caller. */
    readonly storageProfileId: string;
    /** Relative path within the source root. */
    readonly authorizedSubpath: string;
    /** Absolute target inside the environment. */
    readonly mountPath: string;
    /** Requested file access. */
    readonly mode: ResolvedStorageMount["mode"];
}

/** Storage revision the caller has authorized for the requested profile. */
export interface AuthorizedStorageRevision
{
    /** Stable revision identity. */
    readonly revisionId: string;
    /** Storage protocol recorded by the profile. */
    readonly protocol: string;
    /** Decoded immutable configuration for this revision. */
    readonly configuration: unknown;
    /** Reference to the credentials pinned for this revision. */
    readonly secretVersionRef: string | null;
}

/** Grant data needed to persist the authorized revision and its mount selection. */
export interface StorageGrantSelection
{
    /** Identity of this storage grant. */
    readonly grantId: string;
    /** Storage profile requested by the consumer. */
    readonly profileId: string;
    /** Exact profile revision authorized for this mount. */
    readonly revisionId: string;
    /** Authorized subpath within the source root. */
    readonly path: string;
    /** Mount target requested within the environment. */
    readonly mount: string;
    /** Mode from the approved request. */
    readonly mode: string;
    /** Approved storage root reference. */
    readonly root: string;
    /** Storage protocol recorded on the approved revision. */
    readonly protocol: string;
    /** Credential revision reference, if applicable. */
    readonly secretRef: string | null;
}

/** Storage mount fields preserved in the frozen environment selection. */
export type FrozenStorageBinding = Readonly<{
    /** Original mount grant identity. */
    grantId: string;
    /** Original mount grant revision. */
    grantRevision: 1;
    /** Authorized storage profile revision. */
    storageProfileRevisionId: string;
    /** Storage protocol selected by the profile. */
    protocol: string;
    /** Subpath allowed within the approved root. */
    authorizedSubpath: string;
    /** Mount target in the provisioned environment. */
    mountPath: string;
    /** Approved access mode. */
    mode: string;
    /** Source reference prior to runtime path resolution. */
    approvedSourceRef: string;
    /** Credential revision reference, if one is needed. */
    secretVersionRef: string | null;
}>;

/**
 * Freezes the requested mount under the approved storage profile revision.
 * @param request - Requested target, access mode, and subpath.
 * @param revision - Current storage revision for the profile the caller authorized.
 * @param nextGrantId - Operation's source of fresh grant identities.
 * @returns Grant input for both the write transaction and the frozen resource selection.
 */
export function freezeStorageGrant(
    request: StorageRequest,
    revision: AuthorizedStorageRevision | undefined,
    nextGrantId: () => string,
): StorageGrantSelection
{
    if (!revision?.revisionId)
    {
        throw new RangeError("Storage profile is unavailable");
    }
    const parsed: unknown = revision.configuration;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    {
        throw new Error("Expected a JSON object");
    }
    const config: Readonly<Record<string, unknown>> = parsed as Record<string, unknown>;
    const root: string = typeof config.sourceRef === "string" ? config.sourceRef : "";
    const allowedModes: readonly string[] = stringList(config.allowedModes);
    const allowedSubpaths: readonly string[] = stringList(config.allowedSubpaths);
    if (!root)
    {
        throw new Error("Storage profile source configuration is unavailable");
    }
    if (!allowedModes.includes(request.mode) ||
        (request.authorizedSubpath === "." && (revision.protocol !== "smb" || !allowedSubpaths.includes("."))) ||
        !containsStorageSubpath(allowedSubpaths, request.authorizedSubpath))
    {
        throw new RangeError("Storage request exceeds the frozen profile authorization");
    }
    return {
        grantId: nextGrantId(),
        profileId: request.storageProfileId,
        revisionId: revision.revisionId,
        path: request.authorizedSubpath,
        mount: request.mountPath,
        mode: request.mode,
        root,
        protocol: revision.protocol,
        secretRef: revision.secretVersionRef,
    };
}

/**
 * Projects the persisted mount selection from the grants used by the reservation.
 * @param grants - Authorized storage grants in acquisition order.
 * @returns Mount records in the original persisted representation.
 */
export function frozenStorageBindings(grants: readonly StorageGrantSelection[]): FrozenStorageBinding[]
{
    return grants.map(frozenStorageBinding);
}

/**
 * Projects a frozen mount selection from one approved storage grant.
 * @param grant - Grant shared with the allocation write transaction.
 * @returns Mount fields stored with the accepted contract.
 */
function frozenStorageBinding(grant: StorageGrantSelection): FrozenStorageBinding
{
    return {
        grantId: grant.grantId,
        grantRevision: 1,
        storageProfileRevisionId: grant.revisionId,
        protocol: grant.protocol,
        authorizedSubpath: grant.path,
        mountPath: grant.mount,
        mode: grant.mode,
        approvedSourceRef: grant.root,
        secretVersionRef: grant.secretRef,
    };
}

/**
 * Builds initial mount inputs from the environment's frozen grant selection.
 * @param storage - Persisted grant objects in reservation order.
 * @param alreadyBound - Whether the operation is replaying a resolved contract.
 * @returns Mount inputs to use for provider observation or bound-contract replay.
 */
export function decodeProvisionMounts(storage: readonly Readonly<Record<string, unknown>>[], alreadyBound: boolean): ResolvedStorageMount[]
{
    const mounts: ResolvedStorageMount[] = storage.map(decodeProvisionMount);
    return alreadyBound ? mounts : validateProvisionMounts(mounts);
}

/**
 * Reads the provider-facing mount input derived from a frozen storage grant.
 * @param entry - Mount in the persisted selection.
 * @returns Initial binding with an explicit provisional source reference.
 */
function decodeProvisionMount(entry: Readonly<Record<string, unknown>>): ResolvedStorageMount
{
    const grantId: string = requiredString(entry.grantId);
    if (entry.grantRevision !== 1)
    {
        throw new Error("Persisted grant revision is invalid");
    }
    const revisionId: string = requiredString(entry.storageProfileRevisionId);
    const protocol: unknown = entry.protocol;
    if (protocol !== "nfs" && protocol !== "smb" && protocol !== "local")
    {
        throw new Error("Persisted storage protocol is invalid");
    }
    const authorizedSubpath: string = requiredString(entry.authorizedSubpath);
    const approvedSourceRef: string = requiredString(entry.approvedSourceRef);
    const target: string = requiredString(entry.mountPath);
    const mode: unknown = entry.mode;
    if (mode !== "read_only" && mode !== "read_write")
    {
        throw new Error("Persisted storage mode is invalid");
    }
    return {
        grantId,
        grantRevision: 1,
        revisionId,
        protocol,
        authorizedSubpath,
        approvedSourceRef,
        resolvedSourceRef: approvedSourceRef,
        sourceValidationEvidenceId: `simulator:${grantId}`,
        target,
        mode,
        secretVersionRef: typeof entry.secretVersionRef === "string" ? entry.secretVersionRef : null,
    };
}

/**
 * Restores mount observations from an already bound provision contract.
 * @param initial - Provisional bindings read from the accepted grant selection.
 * @param storedBindings - Decoded mount observations from the resolved contract.
 * @param allowLegacyUnobserved - Whether replay may retain explicit provisional sources from older simulated allocations.
 * @returns The observed mount bindings for replay.
 * @remarks Older Simulator allocations may retain their original simulated references.
 */
export function restoreProvisionMounts(initial: ResolvedStorageMount[], storedBindings: unknown, allowLegacyUnobserved: boolean): ResolvedStorageMount[]
{
    if (!Array.isArray(storedBindings))
    {
        throw new Error("Bound mount facts missing");
    }
    if (storedBindings.every(hasResolvedSource))
    {
        return validateProvisionMounts(storedBindings);
    }
    if (!allowLegacyUnobserved)
    {
        throw new Error("Real runtime mount evidence missing");
    }
    return initial;
}

/**
 * Distinguishes a persisted observation from a pre-observation Simulator grant.
 * @param value - Entry from a bound storage snapshot.
 * @returns Whether the record contains an observed source reference.
 */
function hasResolvedSource(value: unknown): boolean
{
    return typeof (value as Readonly<Record<string, unknown>>).resolvedSourceRef === "string";
}

/**
 * Parses every mount returned by the runtime before committing the resolved contract.
 * @param mounts - Provisional or observed bindings to validate.
 * @returns Parsed bindings in the original order.
 */
export function validateProvisionMounts(mounts: readonly unknown[]): ResolvedStorageMount[]
{
    return mounts.map(parseProvisionMount);
}

/**
 * Validates a provider mount using the shared binding schema.
 * @param mount - Provisional or observed binding to validate.
 * @returns The validated binding.
 */
function parseProvisionMount(mount: unknown): ResolvedStorageMount
{
    return resolvedStorageMountSchema.parse(mount);
}

/**
 * Checks that the requested subpath is within at least one authorized subtree.
 * @param prefixes - Approved roots relative to the storage profile.
 * @param path - Requested relative path.
 * @returns Whether any approved subtree contains the requested path.
 */
function containsStorageSubpath(prefixes: readonly string[], path: string): boolean
{
    for (const prefix of prefixes)
    {
        if (path === prefix || path.startsWith(`${prefix.replace(/\/$/u, "")}/`))
        {
            return true;
        }
    }
    return false;
}

/**
 * Reads a required field from the persisted mount selection.
 * @param value - Frozen grant field.
 * @returns The nonempty string.
 */
function requiredString(value: unknown): string
{
    if (typeof value !== "string" || value.length === 0)
    {
        throw new Error("Persisted string field is missing");
    }
    return value;
}

/**
 * Reads the allowed modes or subpaths from a profile configuration.
 * @param value - Stored policy list.
 * @returns The unchanged list, or an empty list if unusable.
 */
function stringList(value: unknown): string[]
{
    return Array.isArray(value) && value.every(isString) ? value : [];
}

/**
 * Checks the item type used by stored profile lists.
 * @param value - Candidate item from a profile list.
 * @returns Whether the item is a string.
 */
function isString(value: unknown): value is string
{
    return typeof value === "string";
}
