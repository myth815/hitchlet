import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
    ArtifactRepositorySchema, ArtifactTagSchema, ghcrOrigin, OciDigestSchema, ToolPackDeclarationSchema,
    type ArtifactDisplayMetadata, type ArtifactRegistryCredential, type PublishArtifact, type VmTemplateDownload,
} from "@hitchlet/contracts";
import { z } from "zod";
import type { ArtifactManifest, ArtifactRegistry, ArtifactUpload, RegistryArtifact, VmTemplateFile } from "./artifact-sources.js";

const ociManifest: "application/vnd.oci.image.manifest.v1+json" = "application/vnd.oci.image.manifest.v1+json";
const ociIndex: "application/vnd.oci.image.index.v1+json" = "application/vnd.oci.image.index.v1+json";
const dockerManifest: "application/vnd.docker.distribution.manifest.v2+json" = "application/vnd.docker.distribution.manifest.v2+json";
const dockerIndex: "application/vnd.docker.distribution.manifest.list.v2+json" = "application/vnd.docker.distribution.manifest.list.v2+json";
const emptyConfig: string = "application/vnd.oci.empty.v1+json";
const toolPack: string = "application/vnd.hitchlet.toolpack.v1";
const vmTemplate: string = "application/vnd.hitchlet.vm-template.v1";
const manifestLimitBytes: number = 16 * 1024 * 1024;
const metadataLimitBytes: number = 256 * 1024;
const cataloguePath: string = "/v2/_catalog";
const repositoryPage: z.ZodType<RepositoryPage> = z.object({ repositories: z.array(ArtifactRepositorySchema) });
const tagPage: z.ZodType<TagPage> = z.object({ tags: z.array(ArtifactTagSchema).nullable() });
const manifestTypes: string = [ociManifest, ociIndex, dockerManifest, dockerIndex].join(", ");
const annotationsSchema: z.ZodType<Record<string, string>> = z.record(z.string(), z.string());
const platformSchema: z.ZodType<RegistryPlatform> = z.object({ architecture: z.string().optional(), os: z.string().optional() });
const imageConfigSchema: z.ZodType<RegistryImageConfig> = z.object({
    architecture: z.string().optional(),
    os: z.string().optional(),
    config: z.object({ Labels: annotationsSchema.nullish() }).nullish(),
});

/** OCI repository catalogue response. */
interface RepositoryPage
{
    /** Repository names on this page. */
    readonly repositories: string[];
}

/** OCI tag listing response. */
interface TagPage
{
    /** Tags on this page, or null for an empty repository. */
    readonly tags: string[] | null;
}

/** Decoded page with its optional continuation header. */
interface RegistryPage<T>
{
    /** Validated response document. */
    readonly page: T;
    /** Pagination link returned by the Registry. */
    readonly link: string | null;
}

/** Repository tag and its reusable authenticated session. */
interface RegistryTag
{
    /** Repository containing the tag. */
    readonly repository: string;
    /** Advertised version tag. */
    readonly reference: string;
    /** Client session scoped to the repository. */
    readonly session: RegistrySession;
}

/** Platform metadata from a Docker or OCI image index. */
interface RegistryPlatform
{
    /** CPU architecture named by the index. */
    readonly architecture?: string | undefined;
    /** Operating system named by the index. */
    readonly os?: string | undefined;
}

/** Verified OS and architecture pair for the catalogue. */
type CataloguedPlatform = NonNullable<ArtifactDisplayMetadata["platforms"]>[number];

/** Display metadata from a Docker or OCI image configuration. */
interface RegistryImageConfig
{
    /** CPU architecture of a single-platform image. */
    readonly architecture?: string | undefined;
    /** Operating system of a single-platform image. */
    readonly os?: string | undefined;
    /** Image runtime configuration. */
    readonly config?: {
        /** OCI metadata stored as Docker image labels. */
        readonly Labels?: Record<string, string> | null | undefined;
    } | null | undefined;
}
/** Registry descriptor limited to identity, type and size. */
interface RegistryDescriptor
{
    /** Blob media type. */
    readonly mediaType: string;
    /** Digest of the referenced content. */
    readonly digest: string;
    /** Advertised payload size. */
    readonly size: number;
    /** Optional OCI descriptor annotations. */
    readonly annotations?: z.infer<typeof annotationsSchema> | undefined;
    /** Platform advertised by an image index descriptor. */
    readonly platform?: z.infer<typeof platformSchema> | undefined;
}

/** Parsed portion of a registry manifest or index. */
interface RegistryManifestDocument
{
    /** Accepted format version. */
    readonly schemaVersion: 2;
    /** Type declared by the manifest. */
    readonly mediaType?: string | undefined;
    /** Custom artifact category, when present. */
    readonly artifactType?: string | undefined;
    /** Annotations attached to the manifest itself. */
    readonly annotations?: z.infer<typeof annotationsSchema> | undefined;
    /** Descriptor of the configuration record. */
    readonly config?: RegistryDescriptor | undefined;
    /** Descriptors for blob payloads. */
    readonly layers?: readonly RegistryDescriptor[] | undefined;
    /** Descriptors of platform-specific manifests. */
    readonly manifests?: readonly RegistryDescriptor[] | undefined;
}

/** Token issuer response. */
interface RegistryTokenReply
{
    /** Distribution token. */
    readonly token?: string | undefined;
    /** Alternative token spelling. */
    readonly access_token?: string | undefined;
}

const descriptor: z.ZodType<RegistryDescriptor> = z.object({
    mediaType: z.string().min(1),
    digest: OciDigestSchema,
    size: z.number().int().nonnegative(),
    annotations: annotationsSchema.optional().catch(undefined),
    platform: platformSchema.optional().catch(undefined),
});
const manifestDocument: z.ZodType<RegistryManifestDocument> = z.object({
    schemaVersion: z.literal(2),
    mediaType: z.enum([ociManifest, ociIndex, dockerManifest, dockerIndex]).optional(),
    artifactType: z.string().optional(),
    annotations: annotationsSchema.optional().catch(undefined),
    config: descriptor.optional(),
    layers: z.array(descriptor).optional(),
    manifests: z.array(descriptor).optional(),
});
const bearerReply: z.ZodType<RegistryTokenReply> = z.object({ token: z.string().optional(), access_token: z.string().optional() });

/** Stable registry failure reason that can be returned without upstream credential details. */
export class ArtifactRegistryError extends Error
{
    /**
     * Describes a registry failure without embedding upstream response content.
     * @param reason - Stable identifier for the failure.
     */
    public constructor(public readonly reason: "registry_auth_required" | "registry_unavailable" | "artifact_missing" | "artifact_invalid" | "artifact_unsupported" | "artifact_tag_conflict")
    {
        super(reason);
        this.name = "ArtifactRegistryError";
    }
}

/** Registry Distribution adapter for immutable manifest reads and OCI artifact publishing. */
export class NativeOciRegistry implements ArtifactRegistry
{
    /**
     * Supplies the normal fetch implementation or a test transport.
     * @param fetcher - HTTP transport.
     */
    public constructor(private readonly fetcher: typeof fetch = fetch)
    {
    }

    /**
     * Checks the OCI version endpoint, treating a challenge as service availability.
     * @param origin - Target registry origin.
     * @param credential - Credential scoped to the origin.
     * @returns Whether the registry answered as an OCI endpoint.
     */
    public async reachable(origin: string, credential?: ArtifactRegistryCredential): Promise<boolean>
    {
        try
        {
            const session: RegistrySession = new RegistrySession(origin, "", credential, this.fetcher);
            const response: Response = await session.request("/v2/");
            const available: boolean = response.ok || (response.status === 401 && response.headers.has("www-authenticate"));
            await response.body?.cancel();
            return available;
        }
        catch
        {
            return false;
        }
    }

    /**
     * Checks the same authenticated endpoint used to discover published versions.
     * @param origin - Registry URL.
     * @param credential - Optional Registry credential.
     * @returns Whether authenticated catalogue discovery is available.
     */
    public async catalogueAvailable(origin: string, credential?: ArtifactRegistryCredential): Promise<boolean>
    {
        const session: RegistrySession = new RegistrySession(origin, "", credential, this.fetcher);
        try
        {
            await session.listingPage(cataloguePath + "?n=1", repositoryPage);
            return true;
        }
        catch
        {
            return false;
        }
    }

    /**
     * Lists tagged releases and reads each verified manifest.
     * @param origin - Registry URL.
     * @param includeDisplay - Whether to inspect auxiliary display metadata.
     * @param credential - Optional Registry credential.
     * @returns Currently advertised releases.
     */
    public async catalogue(origin: string, includeDisplay: boolean, credential?: ArtifactRegistryCredential): Promise<readonly RegistryArtifact[]>
    {
        const catalogue: RegistrySession = new RegistrySession(origin, "", credential, this.fetcher);
        const fetcher: typeof fetch = this.fetcher;
        const repositories: string[] = await catalogue.listing(cataloguePath, repositoryPage, (page: RepositoryPage): string[] => page.repositories);

        /**
         * Lists available tags for a repository.
         * @param repository - Repository name.
         * @returns The advertised tags and associated client session.
         */
        async function readTags(repository: string): Promise<RegistryTag[]>
        {
            const session: RegistrySession = new RegistrySession(origin, repository, credential, fetcher);
            try
            {
                const tags: string[] = await session.listing(session.path("/tags/list"), tagPage, (page: TagPage): string[] => page.tags ?? []);
                return tags.map((reference: string): RegistryTag => ({ repository, reference, session }));
            }
            catch (error)
            {
                if (error instanceof ArtifactRegistryError && error.reason === "artifact_missing")
                {
                    return [];
                }
                throw error;
            }
        }

        /**
         * Reads a manifest if the tag still resolves to a supported release.
         * @param tag - Advertised version tag.
         * @returns The verified manifest and its tag, when available.
         */
        async function readArtifact({ repository, reference, session }: RegistryTag): Promise<RegistryArtifact | undefined>
        {
            try
            {
                return { repository, reference, manifest: await session.manifest(reference, includeDisplay) };
            }
            catch (error)
            {
                if (error instanceof ArtifactRegistryError && (error.reason === "artifact_missing" || error.reason === "artifact_unsupported"))
                {
                    return undefined;
                }
                throw error;
            }
        }

        const versions: RegistryTag[] = (await registryBatches(repositories, readTags)).flat();
        const artifacts: (RegistryArtifact | undefined)[] = await registryBatches(versions, readArtifact);
        return artifacts.filter((artifact: RegistryArtifact | undefined): artifact is RegistryArtifact => artifact !== undefined);
    }

    /**
     * Reads an OCI manifest and verifies its digest against the returned bytes.
     * @param origin - Source origin.
     * @param repository - OCI repository path.
     * @param reference - Version tag or immutable digest.
     * @param credential - Credential scoped to the origin.
     * @returns Verified registry metadata.
     */
    public async inspect(origin: string, repository: string, reference: string, credential?: ArtifactRegistryCredential): Promise<ArtifactManifest>
    {
        return new RegistrySession(origin, repository, credential, this.fetcher).manifest(reference, true);
    }

    /**
     * Resolves the exact VM manifest, then streams only its declared payload.
     * @param origin - Registry URL.
     * @param input - Repository and immutable manifest digest.
     * @param credential - Registry credential.
     * @returns The payload with its original filename.
     */
    public async downloadTemplate(origin: string, input: VmTemplateDownload, credential?: ArtifactRegistryCredential): Promise<VmTemplateFile>
    {
        const session: RegistrySession = new RegistrySession(origin, input.repository, credential, this.fetcher);
        const manifest: ArtifactManifest = await session.manifest(input.digest);
        const file: ArtifactManifest["template"] = manifest.template;
        if (!file)
        {
            throw new ArtifactRegistryError("artifact_unsupported");
        }
        const response: Response = await session.request(session.path("/blobs/" + file.digest), { signal: null });
        await expect(response, 200);
        if (!response.body)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        return { ...file, body: Readable.from(verifyTemplate(response.body, file)) };
    }

    /**
     * Publishes an immutable artifact with a declaration layer and a disk layer.
     * @param origin - Write destination.
     * @param input - User declaration and target repository/tag.
     * @param upload - File and already computed SHA-256.
     * @param credential - Write credential scoped to the origin when required.
     * @returns The manifest re-read from the remote tag.
     */
    public async publish(origin: string, input: PublishArtifact, upload: ArtifactUpload, credential?: ArtifactRegistryCredential): Promise<ArtifactManifest>
    {
        const session: RegistrySession = new RegistrySession(origin, input.repository, credential, this.fetcher, true);
        const config: Blob = new Blob(["{}"]);
        const declaration: Blob = new Blob([JSON.stringify(input.declaration)]);
        const configDigest: string = sha(Buffer.from("{}"));
        const declarationDigest: string = sha(Buffer.from(await declaration.arrayBuffer()));
        const bytes: string = JSON.stringify({
            schemaVersion: 2,
            mediaType: ociManifest,
            artifactType: input.kind === "tool-pack" ? toolPack : vmTemplate,
            config: { mediaType: emptyConfig, digest: configDigest, size: config.size },
            layers: [
                { mediaType: "application/json", digest: declarationDigest, size: declaration.size,
                    annotations: { "org.opencontainers.image.title": "manifest.json" } },
                { mediaType: payloadType(input.fileName), digest: upload.digest, size: upload.bytes.size,
                    annotations: { "org.opencontainers.image.title": input.fileName } },
            ],
        });
        const digest: string = sha(Buffer.from(bytes));
        const previous: ArtifactManifest | undefined = await session.matchPublication(input.tag, digest);
        if (previous)
        {
            return previous;
        }
        await session.upload(config, configDigest);
        await session.upload(declaration, declarationDigest);
        await session.upload(upload.bytes, upload.digest);
        const concurrent: ArtifactManifest | undefined = await session.matchPublication(input.tag, digest);
        if (concurrent)
        {
            return concurrent;
        }
        const response: Response = await session.request(session.path("/manifests/" + input.tag), {
            method: "PUT", body: bytes, headers: { "Content-Type": ociManifest },
        });
        await expect(response, 201);
        const readback: ArtifactManifest = await session.manifest(input.tag);
        if (readback.digest !== digest)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        return readback;
    }
}

/** A bounded OCI request session scoped to one repository and operation. */
class RegistrySession
{
    /** Bearer or Basic authorization scoped to the requested repository. */
    private authorization: string | undefined;

    /**
     * Establishes a request session scoped to one registry and repository.
     * @param origin - Registry origin.
     * @param repository - Target repository.
     * @param credential - Optional origin-bound credential.
     * @param fetcher - HTTP transport.
     * @param write - Whether to ask the token issuer for push access.
     */
    public constructor(
        private readonly origin: string,
        private readonly repository: string,
        private readonly credential: ArtifactRegistryCredential | undefined,
        private readonly fetcher: typeof fetch,
        private readonly write: boolean = false,
    )
    {
    }

    /**
     * Builds a path for the current Distribution repository.
     * @param suffix - Registry operation path.
     * @returns A repository-relative Distribution API path.
     */
    public path(suffix: string): string
    {
        return `/v2/${this.repository}${suffix}`;
    }

    /**
     * Checks whether the desired manifest already owns a release tag or the tag is free.
     * @param reference - Publication tag.
     * @param digest - Digest of the manifest to publish.
     * @returns Verified evidence if the same manifest has already been published.
     */
    public async matchPublication(reference: string, digest: string): Promise<ArtifactManifest | undefined>
    {
        try
        {
            const current: ArtifactManifest = await this.manifest(reference);
            if (current.digest !== digest)
            {
                throw new ArtifactRegistryError("artifact_tag_conflict");
            }
            return current;
        }
        catch (error)
        {
            if (error instanceof ArtifactRegistryError && error.reason === "artifact_missing")
            {
                return undefined;
            }
            if (error instanceof ArtifactRegistryError && error.reason === "artifact_unsupported")
            {
                throw new ArtifactRegistryError("artifact_tag_conflict");
            }
            throw error;
        }
    }

    /**
     * Handles one registry challenge and retries with a scoped credential.
     * @param location - Relative path or a verified same-origin upload URL.
     * @param init - Request method, headers and optional replayable body.
     * @returns The registry response.
     */
    public async request(location: string | URL, init: RequestInit = {}): Promise<Response>
    {
        const url: URL = new URL(location, this.origin);
        if (url.origin !== this.origin)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const headers: Headers = new Headers(init.headers);
        if (this.authorization)
        {
            headers.set("Authorization", this.authorization);
        }
        const timeout: number = init.body instanceof Blob ? 600_000 : 20_000;
        const signal: AbortSignal | null = init.signal === null ? null : init.signal ?? AbortSignal.timeout(timeout);
        const redirect: RequestRedirect = init.redirect ?? (init.method === "PUT" || init.method === "POST" ? "error" : "follow");
        let response: Response = await this.send(url, { ...init, headers, redirect, signal });
        const challenge: string | null = response.headers.get("www-authenticate");
        if (response.status !== 401 || !challenge || url.pathname === "/v2/")
        {
            return response;
        }
        await response.body?.cancel();
        this.authorization = await this.authorize(challenge);
        headers.set("Authorization", this.authorization);
        response = await this.send(url, { ...init, headers, redirect, signal });
        return response;
    }

    /**
     * Reads one page without forwarding credentials to a redirect.
     * @param location - Registry listing URL.
     * @param schema - Expected response document.
     * @returns Validated page and optional pagination link.
     */
    public async listingPage<T>(location: string | URL, schema: z.ZodType<T>): Promise<RegistryPage<T>>
    {
        const response: Response = await this.request(location, { redirect: "error" });
        if (response.status === 404 && new URL(location, this.origin).pathname === cataloguePath)
        {
            await response.body?.cancel();
            throw new ArtifactRegistryError("registry_unavailable");
        }
        await expect(response, 200);
        const page: z.ZodSafeParseResult<T> = schema.safeParse(parseJson((await readManifest(response)).toString("utf8")));
        if (!page.success)
        {
            throw new ArtifactRegistryError("registry_unavailable");
        }
        return { page: page.data, link: response.headers.get("link") };
    }

    /**
     * Follows pagination links on the same Registry endpoint.
     * @param path - Registry listing path.
     * @param schema - Expected response document.
     * @param entries - Reads the list from a page.
     * @returns Deduplicated entries from every page.
     */
    public async listing<T>(path: string, schema: z.ZodType<T>, entries: (page: T) => readonly string[]): Promise<string[]>
    {
        const found: Set<string> = new Set<string>();
        const visited: Set<string> = new Set<string>();
        let next: URL | null = new URL(path + "?n=100", this.origin);
        while (next)
        {
            if (next.origin !== this.origin || next.pathname !== path || next.username || next.password || next.hash || visited.has(next.href))
            {
                throw new ArtifactRegistryError("registry_unavailable");
            }
            visited.add(next.href);
            const { page, link }: RegistryPage<T> = await this.listingPage(next, schema);
            for (const entry of entries(page))
            {
                found.add(entry);
            }
            const target: string | undefined = link?.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?\s*(?:,|$)/iu)?.[1];
            next = target ? URL.parse(target, next) : null;
            if (target && !next)
            {
                throw new ArtifactRegistryError("registry_unavailable");
            }
        }
        return [...found];
    }

    /**
     * Loads and hashes a manifest before extracting its verified type and size.
     * @param reference - Tag or digest.
     * @param includeMetadata - Whether to inspect small metadata blobs for catalogue display.
     * @returns Manifest information.
     */
    public async manifest(reference: string, includeMetadata: boolean = false): Promise<ArtifactManifest>
    {
        const response: Response = await this.request(this.path("/manifests/" + reference), { headers: { Accept: manifestTypes } });
        if (!response.ok)
        {
            await expect(response, 200);
        }
        const bytes: Buffer = await readManifest(response);
        const digest: string = sha(bytes);
        const advertised: string | null = response.headers.get("docker-content-digest");
        if ((advertised && digest !== advertised) || (reference.startsWith("sha256:") && reference !== digest))
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const parsed: z.ZodSafeParseResult<RegistryManifestDocument> = manifestDocument.safeParse(parseJson(bytes.toString("utf8")));
        if (!parsed.success)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const value: RegistryManifestDocument = parsed.data;
        const mediaType: string = value.mediaType ?? response.headers.get("content-type")?.split(";")[0] ?? "";
        const kind: ArtifactManifest["kind"] | undefined = value.artifactType === toolPack ? "tool-pack"
            : value.artifactType === vmTemplate ? "vm-template"
            : !value.artifactType && (mediaType === dockerIndex || mediaType === ociIndex ||
                 value.config?.mediaType === "application/vnd.oci.image.config.v1+json" ||
                 value.config?.mediaType === "application/vnd.docker.container.image.v1+json")
                ? "docker-image" : undefined;
        if (!kind)
        {
            throw new ArtifactRegistryError("artifact_unsupported");
        }
        if (!value.layers && !value.manifests)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const sizeBytes: number = (value.layers ?? value.manifests ?? [])
            .reduce((size: number, item: RegistryDescriptor): number => size + item.size, 0);
        if (!Number.isSafeInteger(sizeBytes))
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const metadata: ArtifactDisplayMetadata | undefined = includeMetadata ? await this.metadata(value, kind) : undefined;
        const toolDiskDigest: string | undefined = kind === "tool-pack"
            ? value.layers?.find((layer: RegistryDescriptor) => layer.mediaType === "application/vnd.hitchlet.disk.ext4")?.digest
            : undefined;
        const layers: RegistryDescriptor[] = kind === "vm-template"
            ? (value.layers ?? []).filter((layer: RegistryDescriptor) => layer.mediaType.startsWith("application/vnd.hitchlet.disk."))
            : [];
        const layer: RegistryDescriptor | undefined = layers.length === 1 ? layers[0] : undefined;
        const name: string | undefined = layer?.annotations?.["org.opencontainers.image.title"];
        const template: ArtifactManifest["template"] = layer && name && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/u.test(name)
            ? { name, digest: layer.digest, size: layer.size } : undefined;
        return { digest, kind, mediaType, sizeBytes, ...(metadata ? { metadata } : {}), ...(toolDiskDigest ? { toolDiskDigest } : {}), ...(template ? { template } : {}) };
    }

    /**
     * Reads declared display details without fetching disk layers or image layers.
     * @param value - Verified manifest document.
     * @param kind - Artifact type identified from the manifest.
     * @returns The available display details.
     */
    private async metadata(value: RegistryManifestDocument, kind: ArtifactManifest["kind"]): Promise<ArtifactDisplayMetadata>
    {
        const indexed: (RegistryPlatform | undefined)[] = (value.manifests ?? []).map((item: RegistryDescriptor) => item.platform);
        if (kind !== "docker-image")
        {
            const declaration: RegistryDescriptor | undefined = value.layers?.find((layer: RegistryDescriptor): boolean =>
                layer.mediaType === "application/json" && layer.annotations?.["org.opencontainers.image.title"] === "manifest.json",
            );
            const parsed: z.ZodSafeParseResult<PublishArtifact["declaration"]> = ToolPackDeclarationSchema.safeParse(await this.metadataBlob(declaration));
            if (parsed.success)
            {
                const description: string | undefined = parsed.data.description?.trim();
                const os: string | undefined = parsed.data.os ?? await this.inferDiskArtifactOs(value, kind);
                return {
                    name: parsed.data.name, version: parsed.data.version, architectures: [parsed.data.architecture],
                    ...(os ? { platforms: [{ os, architecture: parsed.data.architecture }] } : {}),
                    ...(description ? { description } : {}),
                };
            }
            const platforms: CataloguedPlatform[] = cataloguedPlatforms(indexed);
            return { ...displayAnnotations(value.annotations), ...(platforms.length > 0 ? { platforms } : {}) };
        }

        const config: z.ZodSafeParseResult<RegistryImageConfig> = imageConfigSchema.safeParse(await this.metadataBlob(value.config));
        const platforms: CataloguedPlatform[] = cataloguedPlatforms([...indexed, config.data]);
        const architectures: string[] = [...new Set<string>([
            ...(value.manifests ?? []).filter((item: RegistryDescriptor): boolean => item.platform?.os !== "unknown")
                .map((item: RegistryDescriptor): string | undefined => item.platform?.architecture),
            config.data?.architecture,
        ].filter((architecture: string | undefined): architecture is string =>
            !!architecture && architecture !== "unknown" && /^[a-z0-9][a-z0-9_.-]{0,31}$/u.test(architecture),
        ))].slice(0, 32);
        return {
            ...displayAnnotations({ ...config.data?.config?.Labels, ...value.annotations }),
            ...(architectures.length > 0 ? { architectures } : {}),
            ...(platforms.length > 0 ? { platforms } : {}),
        };
    }

    /**
     * Recognizes the platform of existing Hitchlet disk artifacts from their supported format or guest declaration.
     * @param value - Verified OCI manifest.
     * @param kind - Hitchlet artifact kind.
     * @returns A recognized OCI OS identifier when available.
     */
    private async inferDiskArtifactOs(value: RegistryManifestDocument, kind: ArtifactManifest["kind"]): Promise<string | undefined>
    {
        if (kind === "tool-pack")
        {
            return value.layers?.some((layer: RegistryDescriptor): boolean => layer.mediaType === "application/vnd.hitchlet.disk.ext4") ? "linux" : undefined;
        }
        const template: RegistryDescriptor | undefined = value.layers?.find((layer: RegistryDescriptor) =>
            layer.mediaType === "application/json" && layer.annotations?.["org.opencontainers.image.title"] === "template.json",
        );
        const metadata: z.ZodSafeParseResult<Record<"guest", string>> = z.object({ guest: z.string() }).safeParse(await this.metadataBlob(template));
        switch (metadata.data?.guest)
        {
            case "linux":
            case "ubuntu":
            case "debian":
            case "alpine": return "linux";
            case "macos":
            case "darwin": return "darwin";
            case "windows": return "windows";
            default: return undefined;
        }
    }

    /**
     * Reads a bounded metadata blob and accepts it only if it matches the manifest descriptor.
     * @param item - Descriptor of a declaration or image configuration.
     * @returns Parsed metadata if available.
     */
    private async metadataBlob(item: RegistryDescriptor | undefined): Promise<unknown>
    {
        if (!item || item.size > metadataLimitBytes)
        {
            return undefined;
        }
        try
        {
            const response: Response = await this.request(this.path("/blobs/" + item.digest));
            if (!response.ok)
            {
                await response.body?.cancel();
                return undefined;
            }
            const bytes: Buffer = await readManifest(response, metadataLimitBytes);
            return bytes.length === item.size && sha(bytes) === item.digest ? parseJson(bytes.toString("utf8")) : undefined;
        }
        catch
        {
            return undefined;
        }
    }

    /**
     * Uploads a blob only if the destination does not already have it.
     * @param bytes - Blob contents.
     * @param digest - SHA-256 of the contents.
     */
    public async upload(bytes: Blob, digest: string): Promise<void>
    {
        const existing: Response = await this.request(this.path("/blobs/" + digest), { method: "HEAD" });
        if (existing.ok)
        {
            return;
        }
        await expect(existing, 404);
        const start: Response = await this.request(this.path("/blobs/uploads/"), { method: "POST" });
        await expect(start, 202);
        const location: string | null = start.headers.get("location");
        if (!location)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        const put: URL = new URL(location, this.origin);
        const standardUpload: boolean = put.pathname.startsWith(this.path("/blobs/uploads/"));
        const ghcrUpload: boolean = this.origin === ghcrOrigin && put.pathname.startsWith(this.path("/blobs/upload/"));
        if (put.origin !== this.origin || (!standardUpload && !ghcrUpload))
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        put.searchParams.set("digest", digest);
        const stored: Response = await this.request(put, {
            method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes, signal: null,
        });
        await expect(stored, 201);
    }

    /**
     * Exchanges credentials with the registry token issuer.
     * @param challenge - Standard Distribution Bearer or Basic challenge.
     * @returns Authorization for subsequent requests to the origin.
     */
    private async authorize(challenge: string): Promise<string>
    {
        const basic: string | undefined = this.credential
            ? "Basic " + Buffer.from(`${this.credential.username}:${this.credential.password}`).toString("base64")
            : undefined;
        if (/^Basic\s/iu.test(challenge) && basic)
        {
            return basic;
        }
        if (!/^Bearer\s/iu.test(challenge))
        {
            throw new ArtifactRegistryError("registry_auth_required");
        }
        const fields: Record<string, string> = Object.fromEntries(
            [...challenge.matchAll(/([a-z]+)="([^"]+)"/gu)].map((item: RegExpMatchArray): string[] => [item[1] ?? "", item[2] ?? ""]),
        );
        if (!fields.realm)
        {
            throw new ArtifactRegistryError("registry_auth_required");
        }
        const realm: URL = new URL(fields.realm);
        const dockerHubIssuer: boolean = this.origin === "https://registry-1.docker.io" && realm.origin === "https://auth.docker.io";
        if (realm.username || realm.password || (realm.origin !== this.origin &&
            (realm.protocol !== "https:" || (basic && !dockerHubIssuer))))
        {
            throw new ArtifactRegistryError("registry_auth_required");
        }
        if (fields.service)
        {
            realm.searchParams.set("service", fields.service);
        }
        realm.searchParams.set("scope", this.repository ? `repository:${this.repository}:${this.write ? "pull,push" : "pull"}` : "registry:catalog:*");
        const response: Response = await this.send(realm, {
            ...(basic ? { headers: { Authorization: basic } } : {}),
            redirect: "error",
            signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok)
        {
            await response.body?.cancel();
            throw new ArtifactRegistryError("registry_auth_required");
        }
        const parsed: z.ZodSafeParseResult<RegistryTokenReply> = bearerReply.safeParse(await response.json());
        const token: string | undefined = parsed.success ? parsed.data.token ?? parsed.data.access_token : undefined;
        if (!token)
        {
            throw new ArtifactRegistryError("registry_auth_required");
        }
        return "Bearer " + token;
    }

    /**
     * Sends a request without exposing network exceptions to API callers.
     * @param url - Registry or token URL.
     * @param init - HTTP request configuration.
     * @returns HTTP response.
     */
    private async send(url: URL, init: RequestInit): Promise<Response>
    {
        try
        {
            return await this.fetcher(url, init);
        }
        catch
        {
            throw new ArtifactRegistryError("registry_unavailable");
        }
    }
}

/**
 * Keeps verified OCI platform pairs and skips unknown attestation platforms.
 * @param values - Platforms in manifest descriptors or image configuration.
 * @returns Distinct pairs for the release catalogue.
 */
function cataloguedPlatforms(values: readonly (RegistryPlatform | undefined)[]): CataloguedPlatform[]
{
    const platforms: Map<string, CataloguedPlatform> = new Map<string, CataloguedPlatform>();
    for (const item of values)
    {
        if (item?.os && item.architecture && item.os !== "unknown" && item.architecture !== "unknown"
            && /^[a-z0-9][a-z0-9_.-]{0,31}$/u.test(item.os) && /^[a-z0-9][a-z0-9_.-]{0,31}$/u.test(item.architecture))
        {
            const os: string = item.os === "macos" ? "darwin" : item.os;
            platforms.set(os + "/" + item.architecture, { os, architecture: item.architecture });
        }
    }
    return [...platforms.values()].slice(0, 32);
}

/**
 * Limits parallel remote requests while preserving the Registry order.
 * @param items - Items to look up.
 * @param read - Request for one item.
 * @returns Results in input order.
 */
async function registryBatches<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]>
{
    const results: R[] = [];
    for (let start: number = 0; start < items.length; start += 8)
    {
        results.push(...await Promise.all(items.slice(start, start + 8).map(read)));
    }
    return results;
}

/**
 * Reads a manifest with bounded allocation independently from binary blob uploads.
 * @param response - Successful remote manifest response.
 * @param limit - Maximum bytes to buffer.
 * @returns Exact manifest bytes for descriptor digest validation.
 */
async function readManifest(response: Response, limit: number = manifestLimitBytes): Promise<Buffer>
{
    if (!response.body)
    {
        throw new ArtifactRegistryError("artifact_invalid");
    }
    const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length: number = 0;
    try
    {
        while (true)
        {
            const next: ReadableStreamReadResult<Uint8Array> = await reader.read();
            if (next.done)
            {
                return Buffer.concat(chunks, length);
            }
            length += next.value.byteLength;
            if (length > limit)
            {
                await reader.cancel();
                throw new ArtifactRegistryError("artifact_invalid");
            }
            chunks.push(next.value);
        }
    }
    catch (error)
    {
        if (error instanceof ArtifactRegistryError)
        {
            throw error;
        }
        throw new ArtifactRegistryError("registry_unavailable");
    }
    finally
    {
        reader.releaseLock();
    }
}

/**
 * Hashes OCI content.
 * @param bytes - Raw manifest or blob contents.
 * @returns The SHA-256 digest used by an OCI descriptor.
 */
function sha(bytes: Buffer): string
{
    return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

/**
 * Parses an upstream response for schema validation.
 * @param json - Registry response body.
 * @returns Parsed registry input, or undefined for malformed JSON.
 */
function parseJson(json: string): unknown
{
    try
    {
        return JSON.parse(json) as unknown;
    }
    catch
    {
        return undefined;
    }
}

/**
 * Converts standard OCI annotations to bounded display fields.
 * @param annotations - Metadata declared on an artifact or in its configuration.
 * @returns Display details with blank and oversized values omitted.
 */
function displayAnnotations(annotations?: Record<string, string>): ArtifactDisplayMetadata
{
    const name: string | undefined = annotations?.["org.opencontainers.image.title"]?.trim();
    const version: string | undefined = annotations?.["org.opencontainers.image.version"]?.trim();
    const description: string | undefined = annotations?.["org.opencontainers.image.description"]?.trim();
    return {
        ...(name && name.length <= 255 ? { name } : {}),
        ...(version && version.length <= 128 ? { version } : {}),
        ...(description && description.length <= 1600 ? { description } : {}),
    };
}

/**
 * Describes a disk using its file extension.
 * @param fileName - Validated name of the uploaded file.
 * @returns The OCI payload media type.
 */
function payloadType(fileName: string): string
{
    if (/\.tar(?:\.gz)?$/iu.test(fileName))
    {
        return fileName.toLowerCase().endsWith(".gz") ? "application/vnd.hitchlet.disk.tar+gzip" : "application/vnd.hitchlet.disk.tar";
    }
    const extension: string | undefined = fileName.toLowerCase().split(".").at(-1);
    return extension ? `application/vnd.hitchlet.disk.${extension}` : "application/octet-stream";
}

/**
 * Streams a VM payload and verifies its size and digest before the final chunk.
 * @param stream - Registry response body.
 * @param file - Descriptor read from the pinned manifest.
 * @yields The payload chunks in order.
 */
async function* verifyTemplate(stream: ReadableStream<Uint8Array>, file: NonNullable<ArtifactManifest["template"]>): AsyncGenerator<Uint8Array>
{
    const reader: ReadableStreamDefaultReader<Uint8Array> = stream.getReader();
    const hash: ReturnType<typeof createHash> = createHash("sha256");
    let length: number = 0;
    let last: Uint8Array | undefined;
    try
    {
        for (;;)
        {
            const chunk: ReadableStreamReadResult<Uint8Array> = await reader.read();
            if (chunk.done)
            {
                break;
            }
            length += chunk.value.length;
            if (length > file.size)
            {
                throw new ArtifactRegistryError("artifact_invalid");
            }
            hash.update(chunk.value);
            if (last)
            {
                yield last;
            }
            last = chunk.value;
        }
        if (length !== file.size || "sha256:" + hash.digest("hex") !== file.digest)
        {
            throw new ArtifactRegistryError("artifact_invalid");
        }
        if (last)
        {
            yield last;
        }
    }
    finally
    {
        await reader.cancel();
    }
}

/**
 * Checks the HTTP result of a Distribution operation.
 * @param response - Registry response.
 * @param wanted - Required HTTP status code.
 */
async function expect(response: Response, wanted: number): Promise<void>
{
    if (response.status === wanted)
    {
        if (wanted !== 200)
        {
            await response.body?.cancel();
        }
        return;
    }
    await response.body?.cancel();
    throw new ArtifactRegistryError(
        response.status === 401 || response.status === 403 ? "registry_auth_required"
            : response.status === 404 ? "artifact_missing" : "registry_unavailable",
    );
}
