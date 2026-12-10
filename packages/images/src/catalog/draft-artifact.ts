import {
    containerGroupFromRequirements,
    hasFixedSshEndpoint,
    supportsContainerEntrypoint,
    type ContainerGroup,
} from "@hitchlet/contracts/internal";
import { HYPERV_UBUNTU_PLATFORM_BOOTSTRAP } from "@hitchlet/contracts/admin";
import { supportsDockerImageAccess } from "./docker-recipe.js";
import { dockerImageReferencePath } from "./docker-image-reference.js";
import type { ImageMinimumResources } from "../qualification/types.js";

/** Requested platform and resource envelope of a draft artifact. */
export interface DraftArtifactPlatformInput
{
    /** Provider selected for the draft, defaulting to Docker. */
    readonly backendKind?: "docker" | "tart" | "hyperv";
    /** Allocatable environment kind, defaulting to a container. */
    readonly kind?: "container" | "vm";
    /** Processor architecture supplied by the image. */
    readonly architecture: "amd64" | "arm64";
    /** Guest operating system, defaulting to Linux. */
    readonly guestOs?: "linux" | "macos" | "windows";
    /** Pinned registry image or sealed local template reference. */
    readonly artifactRef: string;
    /** Digest pinned in the draft contract. */
    readonly digest: string;
    /** Minimum compute envelope of the artifact. */
    readonly minimumResources: ImageMinimumResources;
    /** Proposed access recipe. */
    readonly access: unknown;
}

/** First version's bootstrap declaration. */
export interface InitialDraftRequirementsInput
{
    /** Bootstrap contract to freeze with the manifest. */
    readonly bootstrap: unknown;
    /** Optional multi-container requirements. */
    readonly containerGroup?: unknown;
}

/** Additional version or artifact's stated requirements. */
export interface AdditionalDraftRequirementsInput
{
    /** Bootstrap, capabilities, and optional container-group requirements. */
    readonly requirements: unknown;
}

/** Artifact declaration accepted by the image draft policy. */
export type DraftArtifactSpecification =
    DraftArtifactPlatformInput & (InitialDraftRequirementsInput | AdditionalDraftRequirementsInput);

/** Resulting provider and guest platform stored with the draft. */
export interface DraftManifestPlatform
{
    /** Provider implementing the image contract. */
    readonly provider: NonNullable<DraftArtifactPlatformInput["backendKind"]>;
    /** Environment the provider can provision from the artifact. */
    readonly kind: NonNullable<DraftArtifactPlatformInput["kind"]>;
    /** Architecture recorded in the artifact and version manifest. */
    readonly architecture: DraftArtifactPlatformInput["architecture"];
    /** Operating system recorded in the artifact and version manifest. */
    readonly guestOs: NonNullable<DraftArtifactPlatformInput["guestOs"]>;
}

/** Normalized bootstrap and optional group stored with a draft artifact. */
export interface DraftManifestRequirements
{
    /** Declared and validated bootstrap contract. */
    readonly bootstrap: unknown;
    /** Capabilities required by the declared bootstrap. */
    readonly requiredCapabilities: readonly string[];
    /** Optional multi-container plan. */
    readonly containerGroup?: unknown;
}

/** Accepted, normalized image contract used by both version and artifact writes. */
export interface PreparedDraftManifest
{
    /** Platform compatible with the artifact and its provider. */
    readonly platform: DraftManifestPlatform;
    /** Normalized bootstrap requirements. */
    readonly requirements: DraftManifestRequirements;
    /** Validated access recipe to persist. */
    readonly access: unknown;
    /** Minimum resources recorded in the frozen contract. */
    readonly minimumResources: ImageMinimumResources;
}

/** Read-only facts about an optional catalog artifact used by a gateway. */
export interface DraftGatewayCatalogFacts
{
    /** Version owning the gateway artifact. */
    readonly versionId: unknown;
    /** Recorded immutable reference. */
    readonly artifactRef: unknown;
    /** Recorded content digest. */
    readonly digest: unknown;
    /** Provider owning the recorded artifact. */
    readonly provider: unknown;
    /** Environment kind described by the artifact. */
    readonly kind: unknown;
    /** Processor architecture described by the artifact. */
    readonly architecture: unknown;
    /** Operating system described by the artifact. */
    readonly guestOs: unknown;
}

/**
 * Validates and normalizes the image contract before persistence.
 * @param input - Draft artifact platform, access, resources and requirements.
 * @returns The prepared manifest consumed by the draft adapters.
 */
export function prepareDraftManifest(input: DraftArtifactSpecification): PreparedDraftManifest
{
    const requirements: DraftManifestRequirements = "requirements" in input
        ? normalizeDraftRequirements(input.requirements)
        : {
            bootstrap: input.bootstrap,
            requiredCapabilities: [],
            ...(input.containerGroup === undefined ? {} : { containerGroup: input.containerGroup }),
        };
    const { cpuMillis, memoryMiB, scratchMiB }: ImageMinimumResources = input.minimumResources;
    if (!Object.values(input.minimumResources).every(Number.isSafeInteger) ||
        cpuMillis < 1 || memoryMiB < 1 || scratchMiB < 0)
    {
        throw new RangeError("Invalid minimum resources");
    }
    const platform: DraftManifestPlatform = validateDraftPlatform(input);
    validateBootstrapAndAccess(requirements, input.access);
    return {
        requirements,
        access: input.access,
        platform,
        minimumResources: input.minimumResources,
    };
}

/**
 * Reads an optional gateway reference from the validated draft requirements.
 * @param requirements - Bootstrap and optional companion container settings.
 * @returns The declared gateway, including any optional catalog artifact identity.
 */
export function draftGatewayReference(requirements: DraftManifestRequirements): ContainerGroup["gateway"] | undefined
{
    const gateway: ContainerGroup["gateway"] | undefined =
        containerGroupFromRequirements(requirements)?.gateway;
    if (gateway)
    {
        validateRegistryArtifact(gateway.artifactRef, gateway.digest);
    }
    return gateway;
}

/**
 * Verifies that the source catalog artifact matches the frozen gateway reference.
 * @param gateway - Gateway reference in the draft's container group.
 * @param architecture - Architecture of the workload and gateway.
 * @param source - Adapter facts for the declared catalog artifact, when found.
 */
export function assertDraftGatewayProvenance(
    gateway: ContainerGroup["gateway"],
    architecture: DraftArtifactPlatformInput["architecture"],
    source: DraftGatewayCatalogFacts | undefined,
): void
{
    if (
        !source ||
        source.versionId !== gateway.imageVersionId ||
        source.artifactRef !== gateway.artifactRef ||
        source.digest !== gateway.digest ||
        source.provider !== "docker" ||
        source.kind !== "container" ||
        source.architecture !== architecture ||
        source.guestOs !== "linux"
    )
    {
        throw new RangeError("Gateway catalog provenance differs from its frozen artifact");
    }
}

/**
 * Checks backend-specific template, bootstrap and access compatibility.
 * @param input - Original draft artifact specification.
 * @returns The platform to freeze in the manifest.
 */
function validateDraftPlatform(input: DraftArtifactSpecification): DraftManifestPlatform
{
    const provider: DraftManifestPlatform["provider"] = input.backendKind ?? "docker";
    const kind: DraftManifestPlatform["kind"] = input.kind ?? "container";
    const guestOs: DraftManifestPlatform["guestOs"] = input.guestOs ?? "linux";
    const architecture: DraftManifestPlatform["architecture"] = input.architecture;
    if (provider === "docker")
    {
        validateRegistryArtifact(input.artifactRef, input.digest);
        if (kind !== "container" || guestOs !== "linux")
        {
            throw new RangeError("Docker artifacts must be Linux containers");
        }
        return { provider, kind, architecture, guestOs };
    }
    const bootstrap: Record<string, unknown> = "requirements" in input
        ? record(record(input.requirements).bootstrap)
        : record(input.bootstrap);
    const access: Record<string, unknown> = record(input.access);
    const mechanism: unknown = bootstrap.mechanism;
    const platformBootstrap: boolean = provider === "hyperv" &&
        guestOs === "linux" && mechanism === HYPERV_UBUNTU_PLATFORM_BOOTSTRAP;
    if (
        kind !== "vm" ||
        architecture !== (provider === "hyperv" ? "amd64" : "arm64") ||
        !(provider === "hyperv" ? ["linux", "windows"] : ["linux", "macos"]).includes(guestOs) ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.artifactRef) ||
        !/^sha256:[a-f0-9]{64}$/.test(input.digest) ||
        (provider === "tart" && input.minimumResources.scratchMiB !== 0) ||
        (!platformBootstrap && mechanism !== (provider === "hyperv"
            ? "hyperv-guest-bootstrap-v1"
            : "tart-guest-bootstrap-v1")) ||
        bootstrap.contractVersion !== "1" ||
        bootstrap.identityReset !== true ||
        !hasFixedSshEndpoint(access.accessProtocols, access.ports) ||
        access.discovery !== "guest_ipv4" ||
        access.readiness !== "authenticated_ssh"
    )
    {
        throw new RangeError("VM drafts require a matching local OS/architecture template, backend guest bootstrap and SSH-only access; Tart requires zero scratch minimum");
    }
    return { provider, kind, architecture, guestOs };
}

/**
 * Validates the base recipe shared by draft artifact variants.
 * @param requirements - Bootstrap requirements already normalized by Images.
 * @param access - Interactive or container entrypoint access declaration.
 */
function validateBootstrapAndAccess(requirements: DraftManifestRequirements, access: unknown): void
{
    containerGroupFromRequirements(requirements);
    if (supportsContainerEntrypoint(requirements, access))
    {
        return;
    }
    const bootstrap: Record<string, unknown> = record(requirements.bootstrap);
    const recipe: Record<string, unknown> = record(access);
    if (Array.isArray(recipe.accessProtocols) && recipe.accessProtocols.includes("vnc"))
    {
        if (!supportsDockerImageAccess("vnc", requirements, access))
        {
            throw new RangeError("VNC requires the fixed Docker desktop recipe");
        }
        return;
    }
    if (
        !isRecord(requirements.bootstrap) ||
        !isRecord(access)
    )
    {
        throw new RangeError("Bootstrap and access contracts are required");
    }
    if (
        !isNamed(bootstrap.mechanism) ||
        !isNamed(bootstrap.contractVersion) ||
        bootstrap.identityReset !== true
    )
    {
        throw new RangeError("Bootstrap requires a versioned mechanism and identity reset contract");
    }
    if (
        !Array.isArray(recipe.accessProtocols) ||
        recipe.accessProtocols.length === 0 ||
        !recipe.accessProtocols.every(isInteractiveProtocol) ||
        !Array.isArray(recipe.ports) ||
        recipe.ports.length === 0 ||
        !recipe.ports.every(isPort) ||
        !isNamed(recipe.account) ||
        !Array.isArray(recipe.allowedSourceCidrs) ||
        !isNamed(recipe.discovery) ||
        !isNamed(recipe.readiness)
    )
    {
        throw new RangeError("Access contract requires protocols, ports, account, allowed sources, discovery, and readiness");
    }
}

/**
 * Normalizes a stored draft declaration without changing its accepted bootstrap.
 * @param value - Submitted draft requirements.
 * @returns Bootstrap, required capabilities and normalized group.
 */
function normalizeDraftRequirements(value: unknown): DraftManifestRequirements
{
    if (!isRecord(value))
    {
        throw new RangeError("Draft requirements must be an object");
    }
    const bootstrap: unknown = value.bootstrap !== undefined ? value.bootstrap : value;
    const capabilities: unknown = value.requiredCapabilities ?? [];
    if (!Array.isArray(capabilities) || !capabilities.every(isNamed))
    {
        throw new RangeError("Required capabilities must be named strings");
    }
    const containerGroup: ContainerGroup | undefined =
        containerGroupFromRequirements({ ...value, bootstrap });
    return {
        bootstrap,
        requiredCapabilities: capabilities,
        ...(containerGroup === undefined ? {} : { containerGroup }),
    };
}

/**
 * Validates that the supplied registry reference and digest describe the same OCI artifact.
 * @param reference - Proposed digest-pinned registry reference.
 * @param digest - Artifact content digest supplied with the reference.
 */
function validateRegistryArtifact(reference: string, digest: string): void
{
    dockerImageReferencePath(reference);
    if (!/^sha256:[a-f0-9]{64}$/.test(digest) || !reference.endsWith(`@${digest}`))
    {
        throw new RangeError("Artifact reference and digest must pin the same OCI manifest by SHA-256 digest");
    }
}

/**
 * Checks that an unknown value may be read as a declaration object.
 * @param value - Candidate declaration value.
 * @returns Whether the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads a declaration object for optional field access.
 * @param value - Candidate declaration value.
 * @returns The original object or an empty object.
 */
function record(value: unknown): Record<string, unknown>
{
    return isRecord(value) ? value : {};
}

/**
 * Checks for a nonempty name in a declaration.
 * @param value - Candidate name or descriptive value.
 * @returns Whether the string contains a non-whitespace character.
 */
function isNamed(value: unknown): value is string
{
    return typeof value === "string" && value.trim().length > 0;
}

/**
 * Checks whether the declared protocol provides interactive access.
 * @param value - Declared access protocol.
 * @returns Whether the protocol is SSH or RDP.
 */
function isInteractiveProtocol(value: unknown): boolean
{
    return value === "ssh" || value === "rdp";
}

/**
 * Checks whether the declared port is a valid transport port.
 * @param value - Declared access port.
 * @returns Whether the value is an integer from one through 65535.
 */
function isPort(value: unknown): boolean
{
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}
