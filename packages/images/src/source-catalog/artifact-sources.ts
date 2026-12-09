import {
    ArtifactRegistryCredentialSchema,
    defaultArtifactSourceId,
    ghcrOrigin,
    type ArtifactDisplayMetadata,
    type ArtifactRegistryCredential,
    type ArtifactSource,
    type ArtifactSourceCatalogue,
    type PublishArtifact,
    type RegisterArtifact,
    type ListedSourceArtifact,
    type SaveArtifactSource,
    type SourceArtifact,
} from "@hitchlet/contracts";
import { ApplicationError } from "@hitchlet/contracts/application-errors";
import { ArtifactRegistryError } from "./oci-registry.js";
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

/** Durable catalogue operations implemented by the storage adapter. */
export interface ArtifactSourceStore
{
    /**
     * Lists stored configuration.
     * @returns Sources with protected references.
     */
    list(): Promise<readonly ArtifactSourceRecord[]>;
    /**
     * Finds one configuration.
     * @param id - Stable source identifier.
     * @returns Configuration if present.
     */
    find(id: string): Promise<ArtifactSourceRecord | undefined>;
    /**
     * Saves a versioned source record.
     * @param record - Configuration and credential reference.
     * @param expectedVersion - Existing version, or zero for creation.
     * @returns Whether the write won.
     */
    save(record: ArtifactSourceRecord, expectedVersion: number): Promise<boolean>;
    /**
     * Pins a verified artifact against its observed source version.
     * @param artifact - Verified immutable reference.
     * @param sourceVersion - Version observed before the registry operation.
     * @param metadata - Display details confirmed by the registry or the publisher.
     * @returns Persisted entry when the source version matches.
     */
    register(artifact: SourceArtifact, sourceVersion: number, metadata?: ArtifactDisplayMetadata): Promise<SourceArtifact | undefined>;
    /**
     * Lists immutable registrations.
     * @param includeDisplay - Whether to include display metadata in the result.
     * @returns Catalogue entries.
     */
    listArtifacts(includeDisplay?: boolean): Promise<readonly ListedSourceArtifact[]>;
}

/** A seekable upload spooled by the transport adapter. */
export interface ArtifactUpload
{
    /** Replayable contents of the artifact. */
    readonly bytes: Blob;
    /** SHA-256 of the corresponding raw bytes. */
    readonly digest: string;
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
    /** Details declared by the verified OCI manifest or one of its small metadata blobs. */
    readonly metadata?: ArtifactDisplayMetadata;
}

/** Registry calls used by the catalogue, isolated from the storage port. */
export interface ArtifactRegistry
{
    /**
     * Probes registry availability.
     * @param origin - Registry URL.
     * @param credential - Optional credential scoped to the origin.
     * @returns Registry reachability.
     */
    reachable(origin: string, credential?: ArtifactRegistryCredential): Promise<boolean>;
    /**
     * Reads and verifies a remote manifest.
     * @param origin - Registry URL.
     * @param repository - Repository path.
     * @param reference - Tag or digest.
     * @param credential - Optional credential scoped to the origin.
     * @returns Verified manifest facts.
     */
    inspect(origin: string, repository: string, reference: string, credential?: ArtifactRegistryCredential): Promise<ArtifactManifest>;
    /**
     * Publishes and reads back the remote manifest.
     * @param origin - Registry URL.
     * @param input - Target and author declaration.
     * @param upload - Bytes and SHA-256.
     * @param credential - Optional credential scoped to the origin.
     * @returns Verified manifest facts.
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

/** Owns source configuration, publication and immutable catalogue registration. */
export class ArtifactSources
{
    /** Serializes publication of the same tag across source aliases in this controller. */
    private readonly publishing: Set<string> = new Set<string>();
    /**
     * Creates the catalogue using explicit storage, registry and credential ports.
     * @param store - Durable source catalogue.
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
     * Reads configured sources and verified immutable entries.
     * @param includeDisplay - Whether to include human-readable artifact details.
     * @returns Catalogue including the built-in GHCR identity.
     */
    public async catalogue(includeDisplay: boolean = false): Promise<ArtifactSourceCatalogue>
    {
        const [records, artifacts]: [readonly ArtifactSourceRecord[], readonly ListedSourceArtifact[]] = await Promise.all([
            this.store.list(), this.store.listArtifacts(includeDisplay),
        ]);
        const sources: ArtifactSource[] = records.map((record: ArtifactSourceRecord): ArtifactSource => record.source);
        if (!sources.some((source: ArtifactSource): boolean => source.id === defaultArtifactSourceId))
        {
            sources.unshift(this.defaultSource().source);
        }
        return { sources, artifacts: [...artifacts] };
    }

    /**
     * Saves a source using the version the administrator edited.
     * @param id - Stable source identifier.
     * @param input - Updated origin, cache and optional credentials.
     * @returns Public source metadata at its new version.
     */
    public async save(id: string, input: SaveArtifactSource): Promise<ArtifactSource>
    {
        const previous: ArtifactSourceRecord | undefined = await this.store.find(id);
        if ((previous?.source.version ?? 0) !== input.version)
        {
            throw new ApplicationError("conflict");
        }
        if ((previous || id === defaultArtifactSourceId) &&
            (previous?.source.origin ?? ghcrOrigin) !== input.origin)
        {
            throw new ApplicationError("invalid_request");
        }

        let credentialRef: string | null = previous?.credentialRef ?? null;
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
            id, name: input.name, origin: input.origin, cacheOrigin: input.cacheOrigin,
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
            this.registry.reachable(record.source.origin, await this.credential(record)),
            record.source.cacheOrigin ? this.registry.reachable(record.source.cacheOrigin) : null,
        ]);
        return { origin, cache };
    }

    /**
     * Verifies an existing registry artifact and pins it in the source catalogue.
     * @param id - Source identifier.
     * @param input - Registry repository, reference and requested category.
     * @returns The version bound to the verified digest.
     */
    public async register(id: string, input: RegisterArtifact): Promise<SourceArtifact>
    {
        const record: ArtifactSourceRecord = await this.requireSource(id);
        const manifest: ArtifactManifest = await this.registry.inspect(
            record.source.origin, input.repository, input.reference, await this.credential(record),
        );
        return this.record(record, input, manifest);
    }

    /**
     * Reads the known single-blob service limit for a publication.
     * @param id - Publishing source identifier.
     * @returns Maximum byte count when the registered service publishes a limit.
     */
    public async publicationLimit(id: string): Promise<number | undefined>
    {
        const record: ArtifactSourceRecord = await this.requireSource(id);
        return record.source.origin === ghcrOrigin ? 10_000_000_000 : undefined;
    }

    /**
     * Publishes bytes to the origin, then records the verified returned manifest.
     * @param id - Source identifier.
     * @param input - Publication metadata.
     * @param upload - File and computed digest from the HTTP upload.
     * @returns The immutable verified entry.
     */
    public async publish(id: string, input: PublishArtifact, upload: ArtifactUpload): Promise<SourceArtifact>
    {
        const record: ArtifactSourceRecord = await this.requireSource(id);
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
            const declaration: PublishArtifact["declaration"] = input.declaration;
            const description: string | undefined = declaration.description?.trim();
            return await this.record(record, { kind: input.kind, repository: input.repository, reference: input.tag }, manifest, {
                name: declaration.name, version: declaration.version, architectures: [declaration.architecture],
                ...(description ? { description } : {}),
            });
        }
        finally
        {
            this.publishing.delete(key);
        }
    }

    /**
     * Pins the remote readback if the edited source still matches its version.
     * @param record - Source captured before talking to the registry.
     * @param input - User-selected repository, kind and reference.
     * @param manifest - Verified remote manifest facts.
     * @param details - Optional declaration supplied with a publication.
     * @returns Durable catalogue entry.
     */
    private async record(record: ArtifactSourceRecord, input: RegisterArtifact, manifest: ArtifactManifest, details?: ArtifactDisplayMetadata): Promise<SourceArtifact>
    {
        if (manifest.kind !== input.kind)
        {
            throw new ApplicationError("invalid_request");
        }
        const artifact: SourceArtifact = {
            ...input, sourceId: record.source.id, digest: manifest.digest,
            mediaType: manifest.mediaType, sizeBytes: manifest.sizeBytes,
        };
        const metadata: ArtifactDisplayMetadata = {
            ...(input.reference.startsWith("sha256:") ? {} : { version: input.reference }),
            ...manifest.metadata,
            ...details,
        };
        const saved: SourceArtifact | undefined = await this.store.register(artifact, record.source.version, metadata);
        if (!saved)
        {
            throw new ApplicationError("conflict");
        }
        return saved;
    }

    /**
     * Loads source configuration or supplies the implicit GHCR default.
     * @param id - Requested source identifier.
     * @returns Its current configuration.
     */
    private async requireSource(id: string): Promise<ArtifactSourceRecord>
    {
        const existing: ArtifactSourceRecord | undefined = await this.store.find(id);
        if (existing)
        {
            return existing;
        }
        if (id === defaultArtifactSourceId)
        {
            return this.defaultSource();
        }
        throw new ApplicationError("not_found");
    }

    /**
     * Supplies the default source when it has no saved version.
     * @returns The built-in source with the configured private-cloud cache.
     */
    private defaultSource(): ArtifactSourceRecord
    {
        return {
            source: {
                id: defaultArtifactSourceId, name: "GitHub Container Registry", origin: ghcrOrigin,
                cacheOrigin: this.defaultCache, version: 0, hasCredential: false,
            },
            credentialRef: null,
        };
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
