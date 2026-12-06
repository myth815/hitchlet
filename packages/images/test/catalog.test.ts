import { describe, expect, it } from "vitest";
import { dockerImageReferencePath, supportsDockerDistributionPlatform, supportsNodeSshRecipe } from "@hitchlet/images";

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
            discovery: "portainer-published-port",
            readiness: "ssh-public-key-authenticated-fingerprint",
        };
        expect(supportsNodeSshRecipe(requirements, recipe)).toBe(true);
        expect(
            supportsNodeSshRecipe(requirements, { ...recipe, ports: [22, 80] }),
        ).toBe(false);
    });
});
