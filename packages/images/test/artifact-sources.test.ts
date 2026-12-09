import { createHash } from "node:crypto";
import { describe, expect, it, vi, type Mock } from "vitest";
import { ghcrOrigin, type PublishArtifact, type SourceArtifact } from "@hitchlet/contracts";
import {
    ArtifactSources, NativeOciRegistry, type ArtifactSourceStore, type ArtifactManifest,
    type ArtifactRegistry, type ArtifactCredentialStore, type ArtifactUpload,
} from "../src/index.js";

const input: PublishArtifact = {
    kind: "tool-pack", repository: "hitchlet/probe", tag: "1.0.0", fileName: "probe.ext4",
    declaration: { name: "Probe", version: "1.0.0", architecture: "arm64" },
};
const sha: string = "sha256:" + "c".repeat(64);
const upload: ArtifactUpload = { bytes: new Blob(["disk"]), digest: sha };
const manifest: ArtifactManifest = {
    digest: sha, kind: "tool-pack", sizeBytes: 4, mediaType: "application/vnd.oci.image.manifest.v1+json",
};

/**
 * Creates a persistence fixture for the publication service.
 * @returns Replaceable store methods.
 */
function store(): ArtifactSourceStore
{
    return {
        list: vi.fn().mockResolvedValue([]), find: vi.fn().mockResolvedValue(undefined),
        save: vi.fn().mockResolvedValue(true), listArtifacts: vi.fn().mockResolvedValue([]),
        register: vi.fn(recordRegistration),
    };
}

/**
 * Mirrors the persisted immutable result.
 * @param artifact - Verified artifact passed to the store.
 * @returns The saved value as persisted by a successful version check.
 */
async function recordRegistration(artifact: SourceArtifact): Promise<SourceArtifact>
{
    return artifact;
}

describe("OCI artifact source review", () =>
{
    it("serializes publication on the same registry tag and releases it after readback", checkConcurrentPublish);
    it("removes an encrypted secret that lost the configuration write race", checkLostCredentialEdit);
    it("rejects a manifest body larger than the bounded parser can accept", checkLargeManifest);
    it("disallows automatic redirect of replayable publication bodies", checkUploadRedirect);
    it("finishes a GHCR blob at its same-repository singular upload path", checkGhcrUploadLocation);
    it("reads and verifies the tool declaration by digest without fetching its disk", checkToolDeclaration);
});

/**
 * Verifies that two publishers cannot both replace a previously empty tag.
 */
async function checkConcurrentPublish(): Promise<void>
{
    const publish: Mock<ArtifactRegistry["publish"]> = vi.fn<ArtifactRegistry["publish"]>();
    const pending: PromiseWithResolvers<ArtifactManifest> = Promise.withResolvers<ArtifactManifest>();
    publish.mockReturnValueOnce(pending.promise).mockResolvedValue(manifest);
    const sources: ArtifactSources = new ArtifactSources(store(), {
        publish, inspect: vi.fn(), reachable: vi.fn(),
    });
    const first: Promise<SourceArtifact> = sources.publish("ghcr", input, upload);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await expect(sources.publish("ghcr", input, upload)).rejects.toMatchObject({ reason: "artifact_tag_conflict" });
    pending.resolve(manifest);
    await expect(first).resolves.toMatchObject({ digest: sha });
    await expect(sources.publish("ghcr", input, upload)).resolves.toMatchObject({ digest: sha });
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
        publish: vi.fn(), inspect: vi.fn(), reachable: vi.fn(),
    }, secrets);
    await expect(sources.save("ghcr", {
        name: "GHCR", origin: "https://ghcr.io", cacheOrigin: null, version: 0,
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
        .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "https://different.example/file" } }));
    await expect(new NativeOciRegistry(fetcher).publish("https://registry.example", input, upload))
        .rejects.toMatchObject({ reason: "registry_unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(5);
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
        metadata: { name: "Probe", version: "1.0.0", architectures: ["arm64"], description },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, new URL(`/v2/${input.repository}/blobs/${digest}`, ghcrOrigin), expect.anything());
}
