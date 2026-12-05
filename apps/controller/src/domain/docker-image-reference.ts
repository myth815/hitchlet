/** Portainer's Docker proxy requires repository separators to remain literal slashes. */
export function dockerImageReferencePath(ref: string): string {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]*)*@sha256:[a-f0-9]{64}$/.test(
      ref,
    )
  )
    throw new RangeError(
      "Docker image reference must be a pinned OCI repository digest",
    );
  return ref.split("/").map(encodeURIComponent).join("/");
}

/** Confirms a registry distribution proof for the exact Engine platform. */
export function supportsDockerDistributionPlatform(
  mediaType: unknown,
  platforms: unknown,
  architecture: string,
): boolean {
  const single =
    mediaType === "application/vnd.oci.image.manifest.v1+json" ||
    mediaType === "application/vnd.docker.distribution.manifest.v2+json";
  const index =
    mediaType === "application/vnd.oci.image.index.v1+json" ||
    mediaType === "application/vnd.docker.distribution.manifest.list.v2+json";
  if (!single && !index) return false;
  // Docker can omit the list for a single manifest. The local image is checked separately.
  if (!Array.isArray(platforms) || platforms.length === 0) return single;
  return platforms.some((item: unknown): boolean => {
    if (
      !item ||
      typeof item !== "object" ||
      !("os" in item) ||
      !("architecture" in item) ||
      item.os !== "linux"
    )
      return false;
    const reported =
      item.architecture === "x86_64"
        ? "amd64"
        : item.architecture === "aarch64"
          ? "arm64"
          : item.architecture;
    return reported === architecture;
  });
}
