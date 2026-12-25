import { describe, expect, it } from "vitest";
import {
    dockerImageReferencePath,
    supportsDockerDistributionPlatform,
    supportsDockerImageAccess,
    supportsPlacementArtifactAccess,
} from "@hitchlet/images";

describe("Docker catalog rules", () =>
{
    it("escapes the pinned digest but preserves repository separators", () =>
    {
        const digest: string = "a".repeat(64);
        expect(
            dockerImageReferencePath("registry:5443/part/worker@sha256:" + digest),
        ).toBe("registry%3A5443/part/worker%40sha256%3A" + digest);
        expect(() =>
            dockerImageReferencePath("registry:5443/part/worker:latest"),
        ).toThrow(RangeError);
    });

    it("requires the target Linux platform for an OCI index", () =>
    {
        const index: string = "application/vnd.oci.image.index.v1+json";
        const manifest: string = "application/vnd.oci.image.manifest.v1+json";
        const platforms: readonly Readonly<Record<string, string>>[] = [
            { os: "windows", architecture: "amd64" },
            { os: "linux", architecture: "aarch64" },
        ];
        expect(supportsDockerDistributionPlatform(index, platforms, "arm64")).toBe(
            true,
        );
        expect(supportsDockerDistributionPlatform(index, platforms, "amd64")).toBe(
            false,
        );
        expect(supportsDockerDistributionPlatform(index, [], "amd64")).toBe(false);
        expect(supportsDockerDistributionPlatform(manifest, [], "amd64")).toBe(
            true,
        );
    });

    it("requires reset, the exact SSH port and authenticated readback for the interactive recipe", () =>
    {
        const requirements: Record<string, unknown> = {
            bootstrap: {
                mechanism: "hitchlet-node-ssh-v1",
                contractVersion: "1",
                identityReset: true,
            },
        };
        const recipe: Record<string, unknown> = {
            accessProtocols: ["ssh"],
            ports: [22],
            account: "workspace",
            discovery: "docker-published-port",
            readiness: "ssh-public-key-authenticated-fingerprint",
        };
        expect(supportsDockerImageAccess("ssh", requirements, recipe)).toBe(true);
        expect(
            supportsDockerImageAccess("ssh", requirements, { ...recipe, ports: [22, 80] }),
        ).toBe(false);
    });
});

it("evaluates Tart, Portainer and simulator access using their installed image recipes", testPlacementAccess);

/**
 * Preserves the preflight distinctions between real access recipes and simulator fixtures.
 */
function testPlacementAccess(): void
{
    const tart: Parameters<typeof supportsPlacementArtifactAccess>[0] = { provider: "tart", executionMode: "tart" };
    const docker: Parameters<typeof supportsPlacementArtifactAccess>[0] = { provider: "docker", executionMode: "docker" };
    const simulator: Parameters<typeof supportsPlacementArtifactAccess>[0] = { provider: "docker", executionMode: "simulator" };
    const vm: Parameters<typeof supportsPlacementArtifactAccess>[1] = { kind: "vm", access: { protocol: "ssh" } };
    const interactive: Parameters<typeof supportsPlacementArtifactAccess>[1] = { kind: "container", access: { protocol: "ssh" } };
    const noAccess: Parameters<typeof supportsPlacementArtifactAccess>[1] = { kind: "container", access: { protocol: "none" } };
    const recordedSsh: Parameters<typeof supportsPlacementArtifactAccess>[2] = {
        requirements: {},
        accessRecipe: { accessProtocols: ["ssh"], account: "workspace" },
    };
    expect(supportsPlacementArtifactAccess(tart, vm, recordedSsh)).toBe(true);
    expect(supportsPlacementArtifactAccess(tart, vm, {
        ...recordedSsh,
        accessRecipe: { ...recordedSsh.accessRecipe, ports: [2222] },
    })).toBe(false);
    expect(supportsPlacementArtifactAccess(tart, vm, {
        ...recordedSsh,
        accessRecipe: { ...recordedSsh.accessRecipe, account: "Invalid!" },
    })).toBe(false);
    expect(supportsPlacementArtifactAccess(simulator, interactive, recordedSsh)).toBe(true);
    expect(supportsPlacementArtifactAccess(docker, interactive, recordedSsh)).toBe(false);

    const entrypoint: Parameters<typeof supportsPlacementArtifactAccess>[2] = {
        requirements: {
            bootstrap: {
                mechanism: "hitchlet-container-entrypoint-v1",
                contractVersion: "1",
                identityReset: true,
            },
        },
        accessRecipe: {
            accessProtocols: [],
            ports: [],
            account: "workspace",
            allowedSourceCidrs: [],
            discovery: "none",
            readiness: "container-running",
        },
    };
    expect(supportsPlacementArtifactAccess(docker, noAccess, entrypoint)).toBe(true);
    expect(supportsPlacementArtifactAccess(docker, interactive, entrypoint)).toBe(false);
    expect(supportsPlacementArtifactAccess(simulator, noAccess, entrypoint)).toBe(false);
}
