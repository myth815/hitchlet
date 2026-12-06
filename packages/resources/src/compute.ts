import type { ResourceContract } from "@hitchlet/contracts";
import { containerGroupFromRequirements, type ContainerGroup, type EffectiveResources } from "@hitchlet/contracts/internal";

/** Compute inputs from a selected immutable artifact and an authorized resource contract. */
export interface ComputeSelection
{
    /** Requested and enforced resource amounts. */
    readonly resources: ResourceContract;
    /** Stable artifact identity. */
    readonly artifactId: string;
    /** Artifact location or source reference. */
    readonly artifactRef: string;
    /** Immutable artifact content identity. */
    readonly artifactDigest: string;
    /** Whether the artifact needs an explicit guest platform. */
    readonly kind: "vm" | "container";
    /** Guest operating system from the artifact metadata. */
    readonly guestOS: unknown;
    /** Architecture from the artifact metadata. */
    readonly architecture: unknown;
    /** Published workload requirements for the selected artifact. */
    readonly requirements: Readonly<Record<string, unknown>>;
}

/** Immutable executable artifact to use for the new environment. */
export interface ComputeArtifact
{
    /** Stable artifact identity. */
    readonly id: string;
    /** Artifact location or source reference. */
    readonly ref: string;
    /** Immutable artifact content identity. */
    readonly digest: string;
    /** Guest operating system for a VM image. */
    readonly guestOS?: "linux" | "macos" | "windows";
    /** Guest architecture for a VM image. */
    readonly architecture?: "amd64" | "arm64";
}

/** Compute inputs to an environment provision plan. */
export interface ComputePlan
{
    /** Selected immutable artifact. */
    readonly artifact: ComputeArtifact;
    /** Validated resource request and limits. */
    readonly resources: ResourceContract;
    /** Optional workload group from the artifact requirements. */
    readonly containerGroup?: ContainerGroup;
}

/**
 * Assembles the compute specification for an allocation from its selected artifact.
 * @param input - Resource contract, selected artifact and published requirements.
 * @returns The artifact, limits and optional workload group used by the provider.
 * @remarks VM targets include the guest OS and architecture from the artifact.
 */
export function planCompute(input: ComputeSelection): ComputePlan
{
    const containerGroup: ContainerGroup | undefined = containerGroupFromRequirements(input.requirements);
    const artifact: ComputeArtifact = {
        id: input.artifactId,
        ref: input.artifactRef,
        digest: input.artifactDigest,
        ...(input.kind === "vm"
            ? { guestOS: readGuestOS(input.guestOS), architecture: readArchitecture(input.architecture) }
            : {}),
    };
    return {
        artifact,
        resources: input.resources,
        ...(containerGroup === undefined ? {} : { containerGroup }),
    };
}

/**
 * Compares the compute limits reported by a provider with the reserved contract.
 * @param resources - Resource limits and enforcement frozen before provisioning.
 * @param observed - Effective limits and enforcement in the readiness receipt.
 * @returns Whether the observed compute limits satisfy the reservation.
 * @remarks The caller checks allocation identity, object membership, and network and mount evidence.
 */
export function provisionLimitsMatch(resources: ResourceContract, observed: EffectiveResources): boolean
{
    return observed.limits.cpuMillis === resources.limit.cpuMillis &&
        observed.limits.memoryMiB === resources.limit.memoryMiB &&
        (observed.scratchEnforcement === "best_effort"
            ? observed.limits.scratchMiB <= resources.limit.scratchMiB
            : observed.limits.scratchMiB === resources.limit.scratchMiB) &&
        observed.cpuEnforcement === "hard" &&
        observed.memoryEnforcement === "hard" &&
        observed.scratchEnforcement === (resources.scratchEnforcement === "required" ? "hard" : "best_effort") &&
        observed.acceleratorAssignments.length === resources.accelerators.length;
}

/**
 * Reads the guest platform for a VM artifact.
 * @param value - OS from the selected immutable artifact.
 * @returns The fixed guest operating system.
 */
function readGuestOS(value: unknown): "linux" | "macos" | "windows"
{
    if (value !== "linux" && value !== "macos" && value !== "windows")
    {
        throw new Error("Persisted Tart guest OS is invalid");
    }
    return value;
}

/**
 * Reads the guest architecture for a VM artifact.
 * @param value - Architecture from the selected immutable artifact.
 * @returns The fixed CPU architecture.
 */
function readArchitecture(value: unknown): "amd64" | "arm64"
{
    if (value !== "amd64" && value !== "arm64")
    {
        throw new Error("Persisted artifact architecture is invalid");
    }
    return value;
}
