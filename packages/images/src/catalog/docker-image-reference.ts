/**
 * Encodes a pinned image reference for Portainer's Docker proxy.
 * @param ref - OCI repository reference pinned by a SHA-256 digest.
 * @returns The reference with repository separators preserved.
 */
export function dockerImageReferencePath(ref: string): string
{
    if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]*)*@sha256:[a-f0-9]{64}$/.test(ref)
    )
    {
        throw new RangeError(
            "Docker image reference must be a pinned OCI repository digest",
        );
    }
    return ref.split("/").map(encodeURIComponent).join("/");
}

/**
 * Confirms registry distribution proof for the exact Engine platform.
 * @param mediaType - Media type of the manifest or manifest index.
 * @param platforms - Platforms reported by the distribution inspection.
 * @param architecture - Architecture of the target Engine.
 * @returns Whether the proof supports the requested Linux platform.
 */
export function supportsDockerDistributionPlatform(
    mediaType: unknown,
    platforms: unknown,
    architecture: string,
): boolean
{
    const single: boolean =
        mediaType === "application/vnd.oci.image.manifest.v1+json" ||
        mediaType === "application/vnd.docker.distribution.manifest.v2+json";
    const index: boolean =
        mediaType === "application/vnd.oci.image.index.v1+json" ||
        mediaType === "application/vnd.docker.distribution.manifest.list.v2+json";
    if (!single && !index)
    {
        return false;
    }
    // Docker can omit the list for a single manifest. The local image is checked separately.
    if (!Array.isArray(platforms) || platforms.length === 0)
    {
        return single;
    }
    return platforms.some((item: unknown): boolean => matchesDockerPlatform(item, architecture));
}

/**
 * Compares one registry platform entry with the expected Engine.
 * @param item - One reported platform entry.
 * @param architecture - Architecture of the target Engine.
 * @returns Whether the entry describes the expected Linux platform.
 */
function matchesDockerPlatform(item: unknown, architecture: string): boolean
{
    if (
        !item ||
        typeof item !== "object" ||
        !("os" in item) ||
        !("architecture" in item) ||
        item.os !== "linux"
    )
    {
        return false;
    }
    const reported: unknown =
        item.architecture === "x86_64"
            ? "amd64"
            : item.architecture === "aarch64"
                ? "arm64"
                : item.architecture;
    return reported === architecture;
}
