import { createHash } from "node:crypto";
import { describe, expect, it, vi, type Mock } from "vitest";
import { defaultArtifactSourceId, ghcrOrigin, PublishArtifactSchema, type PublishArtifact, type SourceArtifact } from "@hitchlet/contracts";
import {
    ArtifactSources, NativeOciRegistry, type ArtifactSourceStore, type ArtifactManifest,
    type ArtifactRegistry, type ArtifactCredentialStore, type ArtifactUpload, type ArtifactSourceRecord,
} from "@hitchlet/images";

const input: PublishArtifact = {
    kind: "tool-pack", repository: "hitchlet/probe", tag: "1.0.0", fileName: "probe.ext4",
    declaration: { name: "Probe", version: "1.0.0", architecture: "arm64" },
};
const sha: string = "sha256:" + "c".repeat(64);
const upload: ArtifactUpload = { bytes: new Blob(["disk"]), digest: sha };
const manifest: ArtifactManifest = {
    digest: sha, kind: "tool-pack", sizeBytes: 4, mediaType: "application/vnd.oci.image.manifest.v1+json",
};

const configured: ArtifactSourceRecord = {
    source: { id: defaultArtifactSourceId, name: "Registry", origin: "https://registry.example",
        cacheOrigin: null, version: 1, hasCredential: false },
    credentialRef: null,
};

/**
 * Creates a fixture for persisted connection settings.
 * @param existing - The optional saved registry connection.
 * @returns Replaceable store methods.
 */
function store(existing?: ArtifactSourceRecord): ArtifactSourceStore
{
    return { find: vi.fn().mockResolvedValue(existing), save: vi.fn().mockResolvedValue(true) };
}

describe("OCI artifact source review", () =>
{
    it("serializes publication on the same registry tag and releases it after readback", checkConcurrentPublish);
    it("removes an encrypted secret that lost the configuration write race", checkLostCredentialEdit);
    it("rejects a manifest body larger than the bounded parser can accept", checkLargeManifest);
    it("disallows automatic redirect of replayable publication bodies", checkUploadRedirect);
    it("preserves multi-terabyte wire lengths and reopens the payload on a Bearer challenge", checkLargeReplayablePublication);
    it("finishes a GHCR blob at its same-repository singular upload path", checkGhcrUploadLocation);
    it("rejects a tag claimed by another publisher while layers are being uploaded", checkConcurrentRegistryTag);
    it("discovers external publications using authenticated, paginated Registry reads", checkCatalogue);
    it("rejects a cross-origin catalogue pagination link", checkInvalidCatalogueLink);
    it("clears the previous credential when the Registry URL changes", checkOriginCredential);
    it("reads and verifies the tool declaration by digest without fetching its disk", checkToolDeclaration);
    it.each(["empty disk", "ambiguous disks", "unverified declaration"] as const)(
        "hides the Windows prewarm action for %s", async (scenario: string): Promise<void> =>
        {
            const declaration: string = JSON.stringify({ ...input.declaration, os: "windows", architecture: "amd64" });
            const digest: string = "sha256:" + createHash("sha256").update(declaration).digest("hex");
            const disk: Record<string, string | number> = {
                digest: sha, mediaType: "application/vnd.hitchlet.disk.vhdx", size: scenario === "empty disk" ? 0 : 32,
            };
            const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
                schemaVersion: 2, mediaType: manifest.mediaType, artifactType: "application/vnd.hitchlet.toolpack.v1",
                layers: [
                    { digest, mediaType: "application/json", size: Buffer.byteLength(declaration), annotations: { "org.opencontainers.image.title": "manifest.json" } },
                    disk, ...(scenario === "ambiguous disks" ? [disk] : []),
                ],
                manifests: [{ digest: sha, mediaType: manifest.mediaType, size: 10, platform: { os: "windows", architecture: "amd64" } }],
            })).mockResolvedValueOnce(new Response(scenario === "unverified declaration" ? "{}" : declaration));
            const release: ArtifactManifest = await new NativeOciRegistry(fetcher).inspect(ghcrOrigin, input.repository, input.tag);
            expect(release.metadata?.platforms).toEqual([{ os: "windows", architecture: "amd64" }]);
            expect(release.windowsToolDiskDigest).toBeUndefined();
            expect(fetcher).toHaveBeenCalledTimes(2);
        },
    );
    it("keeps the OS and architecture paired in a tool-pack OCI index", checkToolIndexPlatforms);
    it.each([
        ["tool-pack", "tool.dmg", "darwin"],
        ["tool-pack", "tool.vhdx", "windows"],
        ["vm-template", "vm.vhdx", "linux"],
        ["vm-template", "vm.vhd", "linux"],
        ["vm-template", "vm.qcow2", "linux"],
        ["vm-template", "vm.raw", "linux"],
        ["vm-template", "vm.img", "linux"],
        ["vm-template", "vm.tar", "linux"],
        ["vm-template", "vm.tar.gz", "windows"],
    ] as const)("requires a declared target OS when publishing %s %s", (kind, fileName, os) =>
    {
        expect(PublishArtifactSchema.safeParse({ ...input, kind, fileName }).success).toBe(false);
        expect(PublishArtifactSchema.safeParse({
            ...input, kind, fileName, declaration: { ...input.declaration, os, architecture: "amd64" },
        }).success).toBe(true);
    });
});

/**
 * Verifies that an OCI tool index preserves its advertised platform combinations.
 */
async function checkToolIndexPlatforms(): Promise<void>
{
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        artifactType: "application/vnd.hitchlet.toolpack.v1",
        manifests: [
            { digest: sha, size: 10, mediaType: manifest.mediaType, platform: { os: "darwin", architecture: "arm64" } },
            { digest: sha, size: 10, mediaType: manifest.mediaType, platform: { os: "linux", architecture: "amd64" } },
        ],
    }));
    const result: ArtifactManifest = await new NativeOciRegistry(fetcher).inspect(ghcrOrigin, input.repository, input.tag);
    expect(result.metadata?.platforms).toEqual([
        { os: "darwin", architecture: "arm64" },
        { os: "linux", architecture: "amd64" },
    ]);
}

/**
 * Verifies that two publishers cannot both replace a previously empty tag.
 */
async function checkConcurrentPublish(): Promise<void>
{
    const publish: Mock<ArtifactRegistry["publish"]> = vi.fn<ArtifactRegistry["publish"]>();
    const pending: PromiseWithResolvers<ArtifactManifest> = Promise.withResolvers<ArtifactManifest>();
    publish.mockReturnValueOnce(pending.promise).mockResolvedValue(manifest);
    const sources: ArtifactSources = new ArtifactSources(store(configured), {
        publish, catalogue: vi.fn(), catalogueAvailable: vi.fn(), reachable: vi.fn(), downloadTemplate: vi.fn(),
    });
    const first: Promise<SourceArtifact> = sources.publish(defaultArtifactSourceId, 1, input, upload);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await expect(sources.publish(defaultArtifactSourceId, 1, input, upload)).rejects.toMatchObject({ reason: "artifact_tag_conflict" });
    pending.resolve(manifest);
    await expect(first).resolves.toMatchObject({ digest: sha });
    await expect(sources.publish(defaultArtifactSourceId, 1, input, upload)).resolves.toMatchObject({ digest: sha });
}

/**
 * Ensures a losing edit leaves no unpublished secret behind.
 */
async function checkLostCredentialEdit(): Promise<void>
{
    const records: ArtifactSourceStore = store();
    vi.mocked(records.save).mockResolvedValue(false);
    const secrets: ArtifactCredentialStore = {
        put: vi.fn().mockResolvedValue("fixture:secret"),
        get: vi.fn(), remove: vi.fn().mockResolvedValue(undefined),
    };
    const sources: ArtifactSources = new ArtifactSources(records, {
        publish: vi.fn(), catalogue: vi.fn(), catalogueAvailable: vi.fn(), reachable: vi.fn(), downloadTemplate: vi.fn(),
    }, secrets);
    await expect(sources.save(defaultArtifactSourceId, {
        origin: configured.source.origin, version: 0,
        credential: { username: "test", password: "test-only" },
    })).rejects.toMatchObject({ code: "conflict" });
    expect(secrets.remove).toHaveBeenCalledExactlyOnceWith("fixture:secret");
}

/**
 * Exercises normalized rejection for an oversized manifest response.
 */
async function checkLargeManifest(): Promise<void>
{
    const registry: NativeOciRegistry = new NativeOciRegistry(
        vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(16 * 1024 * 1024 + 1))),
    );
    await expect(registry.inspect("https://registry.example", input.repository, input.tag))
        .rejects.toMatchObject({ reason: "artifact_invalid" });
}

/**
 * Ensures that a redirect response never results in forwarding a publication body.
 */
async function checkUploadRedirect(): Promise<void>
{
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "https://different.example/file" } }));
    await expect(new NativeOciRegistry(fetcher).publish("https://registry.example", input, upload))
        .rejects.toMatchObject({ reason: "registry_unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(fetcher.mock.calls.at(-1)?.[1]).toMatchObject({ method: "PUT", redirect: "error" });
}

/**
 * Exercises the upload session URI returned by GHCR and reads back the published manifest.
 */
async function checkGhcrUploadLocation(): Promise<void>
{
    const location: string = `/v2/${input.repository}/blobs/upload/session?state=keep`;
    let published: string = "";
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 202, headers: { location } }))
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockImplementationOnce(async (_url, init): Promise<Response> =>
        {
            published = String(init?.body);
            return new Response(null, { status: 201 });
        })
        .mockImplementationOnce(async (): Promise<Response> => new Response(published));
    await expect(new NativeOciRegistry(fetcher).publish(ghcrOrigin, input, upload))
        .resolves.toMatchObject({ kind: "tool-pack", digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) });
    const put: URL = new URL(location, ghcrOrigin);
    put.searchParams.set("digest", "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
    expect(fetcher).toHaveBeenNthCalledWith(4, put, expect.objectContaining({ method: "PUT", redirect: "error" }));
}

/**
 * Rejects a release tag that an independent publisher occupied during the blob upload.
 */
async function checkConcurrentRegistryTag(): Promise<void>
{
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(new Response(null, { status: 202, headers: { location: `/v2/${input.repository}/blobs/uploads/session` } }))
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(Response.json({
            schemaVersion: 2, mediaType: manifest.mediaType,
            artifactType: "application/vnd.hitchlet.toolpack.v1", layers: [],
        }));
    await expect(new NativeOciRegistry(fetcher).publish(configured.source.origin, input, upload))
        .rejects.toMatchObject({ reason: "artifact_tag_conflict" });
    expect(fetcher).toHaveBeenCalledTimes(7);
    expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBeUndefined();
}

/**
 * Exercises a declaration read from a previously published tool pack.
 */
async function checkToolDeclaration(): Promise<void>
{
    const description: string = "Private cache probe";
    const declaration: string = JSON.stringify({ ...input.declaration, description });
    const digest: string = `sha256:${createHash("sha256").update(declaration).digest("hex")}`;
    const body: string = JSON.stringify({
        schemaVersion: 2, mediaType: manifest.mediaType, artifactType: "application/vnd.hitchlet.toolpack.v1",
        layers: [
            { digest, size: Buffer.byteLength(declaration), mediaType: "application/json", annotations: { "org.opencontainers.image.title": "manifest.json" } },
            { digest: sha, size: 4194304, mediaType: "application/vnd.hitchlet.disk.ext4" },
        ],
    });
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>()
        .mockImplementationOnce(async (): Promise<Response> => new Response(body))
        .mockImplementationOnce(async (): Promise<Response> => new Response(declaration));
    await expect(new NativeOciRegistry(fetcher).inspect(ghcrOrigin, input.repository, input.tag)).resolves.toMatchObject({
        metadata: { name: "Probe", version: "1.0.0", architectures: ["arm64"], platforms: [{ os: "linux", architecture: "arm64" }], description },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, new URL(`/v2/${input.repository}/blobs/${digest}`, ghcrOrigin), expect.anything());
}

/**
 * Exercises Basic auth and both pagination levels against an OCI transport fixture.
 */
async function checkCatalogue(): Promise<void>
{
    const artifact: object = {
        schemaVersion: 2, mediaType: manifest.mediaType, artifactType: "application/vnd.hitchlet.toolpack.v1", layers: [],
    };
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Registry"' } }))
        .mockResolvedValueOnce(Response.json({ repositories: [input.repository] }, {
            headers: { Link: '</v2/_catalog?last=hitchlet%2Fprobe&n=100>; rel="next"' },
        }))
        .mockResolvedValueOnce(Response.json({ repositories: [] }))
        .mockResolvedValueOnce(Response.json({ tags: ["1.0.0"] }, {
            headers: { Link: '</v2/hitchlet/probe/tags/list?last=1.0.0>; rel="next"' },
        }))
        .mockResolvedValueOnce(Response.json({ tags: ["1.1.0"] }))
        .mockResolvedValueOnce(Response.json(artifact))
        .mockResolvedValueOnce(Response.json(artifact));
    const registry: NativeOciRegistry = new NativeOciRegistry(fetcher);
    await expect(registry.catalogue(configured.source.origin, false, { username: "tester", password: "fixture" })).resolves.toMatchObject([
        { repository: input.repository, reference: "1.0.0", manifest: { kind: "tool-pack" } },
        { repository: input.repository, reference: "1.1.0", manifest: { kind: "tool-pack" } },
    ]);
    expect(fetcher.mock.calls[1]?.[1]?.headers).toEqual(new Headers({ Authorization: "Basic " + btoa("tester:fixture") }));
    expect(fetcher).toHaveBeenNthCalledWith(3, new URL("/v2/_catalog?last=hitchlet%2Fprobe&n=100", configured.source.origin), expect.anything());
    expect(fetcher).toHaveBeenNthCalledWith(5, new URL("/v2/hitchlet/probe/tags/list?last=1.0.0", configured.source.origin), expect.anything());
}

/**
 * Prevents the Registry from steering catalogue discovery to another origin.
 */
async function checkInvalidCatalogueLink(): Promise<void>
{
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ repositories: [] }, {
        headers: { Link: '<https://other.example/v2/_catalog?last=probe>; rel="next"' },
    }));
    await expect(new NativeOciRegistry(fetcher).catalogue(configured.source.origin, false))
        .rejects.toMatchObject({ reason: "registry_unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(1);
}

/**
 * Prevents an old Registry password from following a changed origin.
 */
async function checkOriginCredential(): Promise<void>
{
    const records: ArtifactSourceStore = store({
        source: { ...configured.source, hasCredential: true },
        credentialRef: "fixture:old",
    });
    const sources: ArtifactSources = new ArtifactSources(records, {
        publish: vi.fn(), catalogue: vi.fn(), catalogueAvailable: vi.fn(), reachable: vi.fn(), downloadTemplate: vi.fn(),
    });
    const origin: string = "https://new.example";
    await expect(sources.save(defaultArtifactSourceId, { origin, version: 1 })).resolves.toMatchObject({
        origin, version: 2, hasCredential: false,
    });
    expect(records.save).toHaveBeenCalledWith(expect.objectContaining({ credentialRef: null }), 1);
    await expect(sources.publicationTarget(defaultArtifactSourceId, 0)).rejects.toMatchObject({ code: "conflict" });
    await expect(sources.publish(defaultArtifactSourceId, 0, input, upload)).rejects.toMatchObject({ code: "conflict" });
}

/**
 * Checks long OCI lengths through a simulated transport without constructing a multi-terabyte file.
 */
async function checkLargeReplayablePublication(): Promise<void>
{
    const size: number = 4 * 1024 ** 4 + 7;
    const source: string = "https://registry.example";
    const open: Mock<Blob["stream"]> = vi.fn((): ReadableStream<Uint8Array<ArrayBuffer>> => new Blob(["small transport fixture"]).stream());
    const lengths: (string | null)[] = [];
    const samples: string[] = [];
    let published: string = "";
    const fetcher: Mock<typeof fetch> = vi.fn<typeof fetch>(async (location, init): Promise<Response> =>
    {
        const url: URL = new URL(String(location));
        if (url.pathname === "/token")
        {
            expect(url.searchParams.get("scope")).toBe("repository:" + input.repository + ":pull,push");
            return Response.json({ token: "push" });
        }
        if (url.pathname.includes("/manifests/"))
        {
            if (init?.method === "PUT")
            {
                published = String(init.body);
                return new Response(null, { status: 201 });
            }
            return new Response(published || null, { status: published ? 200 : 404 });
        }
        if (init?.method === "HEAD")
        {
            return new Response(null, { status: url.pathname.endsWith(sha) ? 404 : 200 });
        }
        if (init?.method === "POST")
        {
            return new Response(null, { status: 202, headers: { location: url.pathname + "session" } });
        }
        if (init?.method !== "PUT" || url.searchParams.get("digest") !== sha)
        {
            throw new Error("Unexpected fixture request");
        }
        expect(init).toMatchObject({ duplex: "half" });
        lengths.push(new Headers(init.headers).get("Content-Length"));
        samples.push(await new Response(init.body).text());
        if (samples.length === 1)
        {
            return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="' + source + '/token"' } });
        }
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer push");
        return new Response(null, { status: 201 });
    });
    const manifest: ArtifactManifest = await new NativeOciRegistry(fetcher).publish(source, input, { bytes: { size, stream: open }, digest: sha });
    expect(open).toHaveBeenCalledTimes(2);
    expect(lengths).toEqual([String(size), String(size)]);
    expect(samples).toEqual(["small transport fixture", "small transport fixture"]);
    expect(JSON.parse(published).layers[1].size).toBe(size);
    expect(manifest.sizeBytes).toBeGreaterThan(size);
}
