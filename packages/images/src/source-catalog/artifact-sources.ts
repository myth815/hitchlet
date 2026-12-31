import { supportsSystemProfile, type SystemProfileRelease } from "@hitchlet/contracts/lease-monitoring";
import type { Readable } from "node:stream";
import {
    ArtifactRegistryCredentialSchema,
    defaultArtifactSourceId,
    ghcrOrigin,
    type ArtifactDisplayMetadata,
    type ToolPackOciSource,
    type ArtifactRegistryCredential,
    type ArtifactSource,
    type ArtifactSourceCatalogue,
    type PublishArtifact,
    type ListedSourceArtifact,
    type SaveArtifactSource,
    type SourceArtifact,
    type VmTemplateDownload,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { ArtifactRegistryError } from "./oci-registry.js";

export { RegistryArchiveWorker, registryArchiveTargets, type RegistryArchiveQueue, type RegistryArchiveWork } from "./registry-archive-worker.js";

/** Availability of both publishing and private-cloud endpoints. */
export interface ArtifactSourceCheck
{
    /** Whether the authoritative registry is reachable. */
    readonly origin: boolean;
    /** Whether the cache is reachable, or null when it is not configured. */
    readonly cache: boolean | null;
}

/** A stored source and its encrypted credential reference. */
export interface ArtifactSourceRecord
{
    /** Administrator-visible source metadata. */
    readonly source: ArtifactSource;
    /** Protected reference to the source credential. */
    readonly credentialRef: string | null;
}

/** Persists the configured origin and its protected credential reference. */
export interface ArtifactSourceStore
{
    /**
     * Reads connection settings and their encrypted secret reference.
     * @param id - Registry source identifier.
     * @returns The saved connection if it has been configured.
     */
    find(id: string): Promise<ArtifactSourceRecord | undefined>;
    /**
     * Saves connection settings against the version the editor originally read.
     * @param record - Connection settings and secret reference.
     * @param expectedVersion - Version read by the editor.
     * @returns Whether the write won.
     */
    save(record: ArtifactSourceRecord, expectedVersion: number): Promise<boolean>;
}

/** A seekable upload spooled by the transport adapter. */
export interface ArtifactUpload
{
    /** Full byte count and a fresh readable stream for each OCI upload attempt. */
    readonly bytes: Pick<Blob, "size" | "stream">;
    /** SHA-256 of the corresponding raw bytes. */
    readonly digest: string;
}

/** Publication settings captured before reading the incoming file. */
interface ArtifactPublicationTarget
{
    /** Settings version at the start of the upload. */
    readonly version: number;
    /** Known maximum size for a blob at the configured origin. */
    readonly maxLayerBytes?: number;
}

/** Manifest facts verified against the bytes returned by the registry. */
export interface ArtifactManifest
{
    /** SHA-256 of the corresponding raw bytes. */
    readonly digest: string;
    /** Media type returned by OCI Distribution. */
    readonly mediaType: string;
    /** Total size of descriptors listed by this manifest. */
    readonly sizeBytes: number;
    /** Verified category. */
    readonly kind: SourceArtifact["kind"];
    /** Read-only disk descriptor of a tool pack, when published. */
    readonly toolDiskDigest?: string;
    /** Declared Windows/amd64 tool VHDX payload in the display catalogue. */
    readonly windowsToolDiskDigest?: string;
    /** Payload selected from a verified VM manifest. */
    readonly template?: Pick<VmTemplateFile, "name" | "size" | "digest">;
    /** Details declared by the verified OCI manifest or one of its small metadata blobs. */
    readonly metadata?: ArtifactDisplayMetadata;
}

/** A tag advertised by the registry and the manifest it currently resolves to. */
export interface RegistryArtifact
{
    /** Repository advertised by the Registry. */
    readonly repository: string;
    /** Tag advertised by the repository. */
    readonly reference: string;
    /** Verified manifest currently targeted by the tag. */
    readonly manifest: ArtifactManifest;
}

/** A verified VM payload streamed without buffering the disk in memory. */
export interface VmTemplateFile
{
    /** Content digest of the payload, independent of the manifest digest. */
    readonly digest: string;
    /** Name advertised by the manifest. */
    readonly name: string;
    /** Size of the exact payload in bytes. */
    readonly size: number;
    /** Payload stream with a final integrity check. */
    readonly body: Readable;
}

/** Registry transport used by source management. */
export interface ArtifactRegistry
{
    /**
     * Downloads a VM template selected by its immutable manifest digest.
     * @param origin - Registry address.
     * @param input - Repository and manifest digest.
     * @param credential - Credential for this origin.
     * @returns The VM payload and its transfer metadata.
     */
    downloadTemplate(origin: string, input: VmTemplateDownload, credential?: ArtifactRegistryCredential): Promise<VmTemplateFile>;
    /**
     * Probes the optional private cache for a Distribution response.
     * @param origin - Cache endpoint.
     * @returns Whether the endpoint responded as a registry.
     */
    reachable(origin: string): Promise<boolean>;
    /**
     * Checks authenticated access to the origin catalogue.
     * @param origin - Registry URL.
     * @param credential - Optional Registry credential.
     * @returns Whether the catalogue can be read.
     */
    catalogueAvailable(origin: string, credential?: ArtifactRegistryCredential): Promise<boolean>;
    /**
     * Reads tagged artifacts directly from the origin.
     * @param origin - Registry URL.
     * @param includeDisplay - Whether to read additional display metadata.
     * @param credential - Optional Registry credential.
     * @returns The advertised artifacts with verified manifests.
     */
    catalogue(origin: string, includeDisplay: boolean, credential?: ArtifactRegistryCredential): Promise<readonly RegistryArtifact[]>;
    /**
     * Publishes a release to the Registry.
     * @param origin - Registry URL.
     * @param input - Publication metadata and target repository.
     * @param upload - File and digest.
     * @param credential - Optional Registry credential.
     * @returns The verified remote manifest.
     */
    publish(origin: string, input: PublishArtifact, upload: ArtifactUpload, credential?: ArtifactRegistryCredential): Promise<ArtifactManifest>;
}

/** Existing encrypted store capabilities used for write-only credentials. */
export interface ArtifactCredentialStore
{
    /**
     * Resolves encrypted credential bytes.
     * @param ref - Protected credential reference.
     * @returns Stored credential.
     */
    get(ref: string): Promise<string>;
    /**
     * Stores new encrypted credential bytes.
     * @param value - Credential serialized for storage.
     * @returns Protected reference.
     */
    put(value: string): Promise<string>;
    /**
     * Removes a credential after a publication configuration edit lost its version comparison.
     * @param ref - Unused protected reference.
     */
    remove(ref: string): Promise<void>;
}

/** Authenticated Registry access scoped to an approved collector origin. */
interface SystemProfileRegistryConnection
{
    /** Optional read credential for the configured Registry origin. */
    readonly credential?: ArtifactRegistryCredential;
}

/** Owns the release registry connection and forwards catalogue reads and publications. */
export class ArtifactSources
{
    /** Serializes publication of the same tag across source aliases in this controller. */
    private readonly publishing: Set<string> = new Set<string>();
    /**
     * Creates the catalogue using explicit storage, registry and credential ports.
     * @param store - Persisted connection settings.
     * @param registry - OCI endpoint adapter.
     * @param secrets - Controller credential store, when available.
     * @param defaultCache - Optional Studio or site-local cache address.
     */
    public constructor(
        private readonly store: ArtifactSourceStore,
        private readonly registry: ArtifactRegistry,
        private readonly secrets?: ArtifactCredentialStore,
        private readonly defaultCache: string | null = null,
    )
    {
    }

    /**
     * Reads settings independently of remote registry availability.
     * @param id - Registry source identifier.
     * @returns Connection settings if configured.
     */
    public async settings(id: string): Promise<ArtifactSource | null>
    {
        if (id !== defaultArtifactSourceId)
        {
            throw new ApplicationError("not_found");
        }
        return (await this.store.find(id))?.source ?? null;
    }

    /**
     * Lists current tagged versions from the configured Registry.
     * @param includeDisplay - Whether to include human-readable display details.
     * @returns Connection settings and the remote releases.
     */
    public async catalogue(includeDisplay: boolean = false): Promise<ArtifactSourceCatalogue>
    {
        const record: ArtifactSourceRecord | undefined = await this.store.find(defaultArtifactSourceId);
        if (!record)
        {
            return { sources: [], artifacts: [] };
        }
        const remote: readonly RegistryArtifact[] = await this.registry.catalogue(
            record.source.origin, includeDisplay, await this.credential(record),
        );
        const artifacts: ListedSourceArtifact[] = remote.map(({ repository, reference, manifest }: RegistryArtifact): ListedSourceArtifact => ({
            ...sourceArtifact(record.source.id, repository, reference, manifest),
            ...(includeDisplay && manifest.windowsToolDiskDigest ? { windowsToolDiskDigest: manifest.windowsToolDiskDigest } : {}),
            ...(includeDisplay && manifest.metadata ? { metadata: manifest.metadata } : {}),
            ...(includeDisplay && manifest.template ? { templateFileName: manifest.template.name } : {}),
        }));
        return { sources: [record.source], artifacts };
    }

    /**
     * Reads a VM template from the active source under its configured credential.
     * @param id - Registry source ID.
     * @param input - Repository and manifest digest.
     * @returns The verified VM payload.
     */
    public async downloadTemplate(id: string, input: VmTemplateDownload): Promise<VmTemplateFile>
    {
        const record: ArtifactSourceRecord = await this.requireSource(id);
        return this.registry.downloadTemplate(record.source.origin, input, await this.credential(record));
    }

    /**
     * Pins the published profile disk from the configured Registry.
     * @param selection - The selected repository and immutable OCI manifest.
     * @returns Origin and both digests for the selected collector.
     */
    public async pinSystemProfile(selection: ToolPackOciSource): Promise<SystemProfileRelease>
    {
        const record: ArtifactSourceRecord = await this.requireSource(defaultArtifactSourceId);
        const artifacts: readonly RegistryArtifact[] = await this.registry.catalogue(
            record.source.origin, true, await this.credential(record),
        );
        const release: ArtifactManifest | undefined = artifacts.find(
            (candidate: RegistryArtifact): boolean => candidate.repository === selection.repository
                && candidate.manifest.digest === selection.manifestDigest && candidate.manifest.kind === "tool-pack"
                && supportsSystemProfile(candidate.manifest.metadata),
        )?.manifest;
        if (!release?.toolDiskDigest)
        {
            throw new ApplicationError("not_found");
        }
        return { ...selection, origin: record.source.origin, diskDigest: release.toolDiskDigest };
    }

    /**
     * Gives an authenticated Runtime the current read credential for the exact pinned origin.
     * @param origin - Registry origin pinned when the administrator enabled this collector.
     * @returns Current optional credential, or null after the origin was replaced.
     */
    public async systemProfileConnection(origin: string): Promise<SystemProfileRegistryConnection | null>
    {
        const record: ArtifactSourceRecord | undefined = await this.store.find(defaultArtifactSourceId);
        if (record?.source.origin !== origin)
        {
            return null;
        }
        const credential: ArtifactRegistryCredential | undefined = await this.credential(record);
        return credential ? { credential } : {};
    }

    /**
     * Saves a source using the version the administrator edited.
     * @param id - Stable source identifier.
     * @param input - Updated origin, cache and optional credentials.
     * @returns Public source metadata at its new version.
     */
    public async save(id: string, input: SaveArtifactSource): Promise<ArtifactSource>
    {
        if (id !== defaultArtifactSourceId)
        {
            throw new ApplicationError("not_found");
        }
        const previous: ArtifactSourceRecord | undefined = await this.store.find(id);
        if ((previous?.source.version ?? 0) !== input.version)
        {
            throw new ApplicationError("conflict");
        }
        let credentialRef: string | null = previous?.source.origin === input.origin ? previous.credentialRef : null;
        let newCredential: string | undefined;
        if (input.credential === null)
        {
            credentialRef = null;
        }
        else if (input.credential !== undefined)
        {
            if (!this.secrets)
            {
                throw new ApplicationError("access_material_unavailable");
            }
            newCredential = await this.secrets.put(JSON.stringify(input.credential));
            credentialRef = newCredential;
        }

        const source: ArtifactSource = {
            id, name: "Registry", origin: input.origin,
            cacheOrigin: previous ? previous.source.cacheOrigin : this.defaultCache,
            version: input.version + 1,
            hasCredential: credentialRef !== null,
        };
        if (!await this.store.save({ source, credentialRef }, input.version))
        {
            if (newCredential)
            {
                await this.secrets?.remove(newCredential);
            }
            throw new ApplicationError("conflict");
        }
        return source;
    }

    /**
     * Probes the endpoints used by public and private environments.
     * @param id - Source identifier.
     * @returns Origin and cache availability without sharing origin credentials with the cache.
     */
    public async check(id: string): Promise<ArtifactSourceCheck>
    {
        const record: ArtifactSourceRecord = await this.requireSource(id);
        const [origin, cache]: [boolean, boolean | null] = await Promise.all([
            this.registry.catalogueAvailable(record.source.origin, await this.credential(record)),
            record.source.cacheOrigin ? this.registry.reachable(record.source.cacheOrigin) : null,
        ]);
        return { origin, cache };
    }

    /**
     * Pins the publication destination before spooling the incoming upload.
     * @param id - Registry source identifier.
     * @param expectedVersion - Settings version selected by the publisher.
     * @returns The settings version and remote upload limit if known.
     */
    public async publicationTarget(id: string, expectedVersion: number): Promise<ArtifactPublicationTarget>
    {
        const { source }: ArtifactSourceRecord = await this.requireSource(id, expectedVersion);
        return {
            version: source.version,
            ...(source.origin === ghcrOrigin ? { maxLayerBytes: 10_000_000_000 } : {}),
        };
    }

    /**
     * Publishes bytes to the pinned origin.
     * @param id - Registry source identifier.
     * @param expectedVersion - Settings version recorded before spooling.
     * @param input - Publication metadata and repository.
     * @param upload - File and computed digest.
     * @returns Artifact information from the verified remote manifest.
     */
    public async publish(id: string, expectedVersion: number, input: PublishArtifact, upload: ArtifactUpload): Promise<SourceArtifact>
    {
        const record: ArtifactSourceRecord = await this.requireSource(id, expectedVersion);
        const key: string = `${record.source.origin}/${input.repository}:${input.tag}`;
        if (this.publishing.has(key))
        {
            throw new ArtifactRegistryError("artifact_tag_conflict");
        }
        this.publishing.add(key);
        try
        {
            const credential: ArtifactRegistryCredential | undefined = await this.credential(record);
            const manifest: ArtifactManifest = await this.registry.publish(record.source.origin, input, upload, credential);
            return sourceArtifact(id, input.repository, input.tag, manifest);
        }
        finally
        {
            this.publishing.delete(key);
        }
    }

    /**
     * Loads the configured Registry for a remote action.
     * @param id - Registry source identifier.
     * @param expectedVersion - Required settings version for an intended write, if any.
     * @returns The configured connection.
     */
    private async requireSource(id: string, expectedVersion?: number): Promise<ArtifactSourceRecord>
    {
        const record: ArtifactSourceRecord | undefined = id === defaultArtifactSourceId ? await this.store.find(id) : undefined;
        if (!record)
        {
            throw new ApplicationError("not_found");
        }
        if (expectedVersion !== undefined && record.source.version !== expectedVersion)
        {
            throw new ApplicationError("conflict");
        }
        return record;
    }

    /**
     * Resolves the credential for the exact source used in the request.
     * @param record - Stored source configuration.
     * @returns OCI username and token, if configured.
     */
    private async credential(record: ArtifactSourceRecord): Promise<ArtifactRegistryCredential | undefined>
    {
        if (!record.credentialRef)
        {
            return undefined;
        }
        if (!this.secrets)
        {
            throw new ApplicationError("access_material_unavailable");
        }
        try
        {
            return ArtifactRegistryCredentialSchema.parse(JSON.parse(await this.secrets.get(record.credentialRef)));
        }
        catch
        {
            throw new ApplicationError("access_material_unavailable");
        }
    }
}

/**
 * Projects a verified OCI manifest into the artifact response.
 * @param sourceId - Registry source identifier.
 * @param repository - Repository path.
 * @param reference - Registry tag.
 * @param manifest - Verified remote manifest.
 * @returns The artifact identity.
 */
function sourceArtifact(sourceId: string, repository: string, reference: string, manifest: ArtifactManifest): SourceArtifact
{
    return {
        sourceId, repository, reference, kind: manifest.kind,
        digest: manifest.digest, mediaType: manifest.mediaType, sizeBytes: manifest.sizeBytes,
    };
}

export { RegistryArchive, type ArchiveSeal, type RegistryRepositoryResolver } from "./registry-archive.js";
export { SiteRegistryCache, type AuthorizedCacheRoute, type RegistryCacheRequest } from "../cache/site-registry-cache.js";
