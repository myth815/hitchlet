import type { Id } from "@hitchlet/contracts";
import type { RegistryObjectRef } from "@hitchlet/contracts/internal";
import {
    ArtifactRegistryError, copyClosure, registryPinTag, verifyClosure,
    type OciContentRepository, type OciManifest,
} from "@hitchlet/oci-client";
import { assertRegistryRoot } from "../source-catalog/registry-archive.js";

/** An authorized replica fetch requested by the scheduler or a Storage operation. */
export interface RegistryCacheRequest
{
    /** Consumer whose access must be checked on hits as well as misses. */
    readonly consumerId: Id;
    /** Destination site. */
    readonly siteId: Id;
    /** Exact object to make available at the site. */
    readonly root: RegistryObjectRef;
}

/** Registry data plane bound to authorized origin and destination repositories. */
export interface AuthorizedCacheRoute
{
    /** Scope within which a transfer may be shared. */
    readonly authorizationDomainId: Id;
    /** Identity of the chosen site cache repository. */
    readonly targetRef: Id;
    /**
     * Opens the already authorized upstream repository on a miss.
     * @returns Upstream OCI access.
     */
    upstream(): Promise<OciContentRepository>;
    /** Site cache OCI access. */
    readonly target: OciContentRepository;
}

/** Loads an authorized immutable closure into the Registry at the selected site. */
export class SiteRegistryCache
{
    /** One root publication per authorized repository and digest in this process. */
    private readonly active: Map<string, Promise<Id>> = new Map<string, Promise<Id>>();

    /**
     * Supplies the Storage or catalogue authorization check for every fetch.
     * @param authorize - Resolves the authorized route and obtains its active reference hold.
     */
    public constructor(
        private readonly authorize: (request: RegistryCacheRequest) => Promise<AuthorizedCacheRoute>,
    )
    {
    }

    /**
     * Coordinates a site copy and returns the location after publishing the root.
     * @param request - Consumer, site and exact Registry object.
     * @returns Site repository reference at which the root is available.
     */
    public async ensure(request: RegistryCacheRequest): Promise<Id>
    {
        const route: AuthorizedCacheRoute = await this.authorize(request);
        const key: string = JSON.stringify([
            route.authorizationDomainId, request.siteId, route.targetRef,
            request.root.source, request.root.digest, request.root.sizeBytes,
        ]);
        const existing: Promise<Id> | undefined = this.active.get(key);
        if (existing)
        {
            return existing;
        }
        const copy: Promise<Id> = this.copy(route, request.root);
        this.active.set(key, copy);
        try
        {
            return await copy;
        }
        finally
        {
            this.active.delete(key);
        }
    }

    /**
     * Checks the receiving closure on a hit and repairs any missing objects.
     * @param route - Authorized source and site repository.
     * @param root - Requested immutable root.
     * @returns Site cache repository reference.
     */
    private async copy(route: AuthorizedCacheRoute, root: RegistryObjectRef): Promise<Id>
    {
        try
        {
            const manifest: OciManifest = await route.target.manifest(registryPinTag(root.digest));
            assertRegistryRoot(root, manifest);
            await verifyClosure(route.target, manifest);
            return route.targetRef;
        }
        catch (error)
        {
            if (!(error instanceof ArtifactRegistryError) || error.reason !== "artifact_missing")
            {
                throw error;
            }
        }
        const source: OciContentRepository = await route.upstream();
        const manifest: OciManifest = await source.manifest(root.digest);
        assertRegistryRoot(root, manifest);
        await copyClosure(source, route.target, manifest);
        return route.targetRef;
    }
}
