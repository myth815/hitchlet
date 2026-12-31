import { Tag, TagSet } from "@differentiableai/foundation/tags";
import { foundationCapabilityQuery } from "@hitchlet/contracts";
import type {
    AcceptedTicketApplication as CandidateContract,
    PlacementAdmission,
    PlacementArtifactFacts,
    PlacementCandidateFacts,
    PlacementCapabilityChecks,
    PlacementDirectory,
    PlacementExecutionMode,
    TicketPlacementMatcher,
} from "@hitchlet/contracts/ticket-admission";
import { containerGroupFromRequirements } from "@hitchlet/contracts/internal";
import {
    applyLivePlacement,
    assessCandidate,
    assessEnvironmentPlacement,
    readEnvironmentDisks,
    requiresEnvironmentBinding,
    toolDiskPlacementBlocker,
    type CandidateArtifact,
    type CandidateAssessment,
    type CandidateDecision,
    type EnvironmentDisks,
    type EnvironmentPlacementFacts,
} from "@hitchlet/scheduling";

/** Installed evidence for combinations that need Storage and Capacity placement together. */
export interface EnvironmentPlacementCheck
{
    /** Consumer identity that owns the accepted storage selection. */
    readonly consumerId?: string;
    /** Runtime, artifact and capability observations on the target node. */
    readonly candidate: PlacementCandidateFacts;
    /** Original resource and access requirements. */
    readonly contract: CandidateContract;
    /** Frozen system and workspace versions, when the application selected them. */
    readonly disks: EnvironmentDisks | undefined;
    /** Exact revision of the consumer's authorized network profile. */
    readonly networkRevisionId: string;
    /** Frozen network policy and membership grant. */
    readonly network: Readonly<Record<string, unknown>>;
    /** Time of the shared placement assessment. */
    readonly now: number;
}

/** Registered placement checks plus the combined Storage and Capacity evidence. */
interface PlacementChecks extends PlacementCapabilityChecks
{
    /**
     * Reads the verified combination and current data and capacity observations without reserving it.
     * @param input - The exact terms that must also hold for disk-only fallback.
     * @returns Facts and a candidate-specific fence to use for the atomic reservation.
     */
    observeEnvironment?(input: EnvironmentPlacementCheck): Promise<EnvironmentPlacementFacts>;
}

/** Applies one matching decision to admission, previews and reservations. */
export class TicketCandidateMatcher implements TicketPlacementMatcher
{
    /**
     * Shares inventory and admission sources across all three entry points.
     * @param directory - Inventory and capacity observations.
     * @param installed - Installed execution, image, inventory and maintenance checks.
     */
    public constructor(
        private readonly directory: PlacementDirectory,
        private readonly installed: PlacementChecks,
    )
    {
    }

    /**
     * Shares directory reads within one call to reserveNext.
     * @param now - Time common to the eligible queue and its observations.
     * @returns A matcher with pass-local directory facts.
     */
    public forSchedulingPass(now: number): TicketPlacementMatcher
    {
        const directory: PlacementDirectory | undefined = this.directory.forSchedulingPass?.(now);
        return directory === undefined ? this : new TicketCandidateMatcher(directory, this.installed);
    }

    /**
     * Finds inventory candidates for the frozen request.
     * @param contract - The accepted request.
     * @param imageVersion - The resolved image version ID.
     * @returns The candidate snapshots in established scheduling order.
     */
    public findCandidates(
        contract: CandidateContract,
        imageVersion: string,
    ): Promise<readonly PlacementCandidateFacts[]>
    {
        return this.directory.schedulingCandidates({
            imageVersion,
            ...(contract.managedNetwork && { projectId: contract.managedNetwork.networkId }),
            providers: contract.allowedProviders,
            siteIds: contract.siteIds,
            nodeIds: contract.allowedNodeIds ?? [],
            machineIds: contract.allowedMachineIds ?? [],
            kind: contract.kind,
            architectures: contract.allowedArchitectures ?? [],
            ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
        });
    }

    /**
     * Evaluates the frozen request against structural fit and live host admission.
     * @param candidate - - Inventory and observation for one Node.
     * @param contract - - The accepted resource request.
     * @param networkRevisionId - - Frozen network revision ID.
     * @param frozen - - Frozen network and storage selection.
     * @param now - - Evaluation time used for observation freshness.
     * @param consumerId - Consumer owning the accepted checkout selection.
     * @returns Fit and all blockers for this candidate.
     */
    public async decide(
        candidate: PlacementCandidateFacts,
        contract: CandidateContract,
        networkRevisionId: string,
        frozen: Record<string, unknown>,
        now: number,
        consumerId?: string,
    ): Promise<CandidateAssessment>
    {
        const mode: PlacementExecutionMode = candidate.executionMode;
        const caps: Record<string, unknown> = candidate.capabilities;
        const toolDisk: CandidateContract["resources"]["toolDisk"] = contract.resources.toolDisk;
        const diskBlocker: string | null = toolDisk ? toolDiskPlacementBlocker(toolDisk, mode === "hyperv" ? caps.toolDiskCache : undefined) : null;
        const disks: EnvironmentDisks | undefined = frozen.environmentDisks === undefined
            ? undefined : readEnvironmentDisks(frozen.environmentDisks);
        const projectBlocker: string | null = frozen.workspace !== undefined && !supportsProjectWorkspace(candidate, frozen)
            ? "project_workspace_unsupported" : null;
        const network: Record<string, unknown> = object(frozen.network);
        const guestBlocker: string | null = contract.kind === "vm" && contract.managedNetwork &&
            (network.mode !== "trusted_nat" || contract.access.protocol !== "ssh" ||
                (contract.guestOs && contract.guestOs !== candidate.artifact?.guestOs) || !supportsGuestNetwork(candidate))
            ? "guest_network_unsupported" : null;
        const guestDirectory: boolean = contract.kind === "vm" && !!contract.managedNetwork &&
            mode === "tart" && candidate.artifact?.guestOs === "macos" && !guestBlocker;
        const endpointBlocker: string | null = (network.exit !== undefined || (contract.projectServices !== undefined && !guestDirectory)) &&
            (mode !== "docker" || candidate.provider !== "docker" || candidate.artifact?.guestOs !== "linux" ||
                (network.exit !== undefined && candidate.artifact.requirements.containerGroup !== undefined))
            ? (network.exit !== undefined ? "network_exit_unsupported" : "project_service_unsupported") : null;
        const endpoints: unknown = frozen.projectEndpointNodeIds;
        const routes: unknown = frozen.projectRouteFallbackNodeIds;
        const useRoute: boolean = candidate.projectTransport === "route" && Array.isArray(routes) && routes.includes(candidate.nodeId);
        const endpoint: boolean | undefined = contract.kind === "vm" || network.exit !== undefined || contract.projectServices !== undefined ? true :
            Array.isArray(endpoints) ? endpoints.includes(candidate.nodeId) && !useRoute : undefined;
        const transportBlocker: string | null = contract.managedNetwork && candidate.projectTransport && endpoint !== undefined &&
            (candidate.projectTransport === "endpoint") !== endpoint ? "project_network_unavailable" : null;
        const single: unknown = frozen.projectSingleContainerNodeIds;
        const groupBlocker: string | null = endpoint && Array.isArray(single) && single.includes(candidate.nodeId) &&
            candidate.artifact?.requirements.containerGroup !== undefined ? "project_network_unavailable" : null;
        const systemBlocker: string | null = disks &&
            (disks.system.imageVersionId !== contract.image.versionId || disks.system.kind !== contract.kind ||
                !candidate.artifact || disks.system.os !== candidate.artifact.guestOs || disks.system.architecture !== candidate.artifact.architecture)
            ? "environment_system_unavailable" : null;
        const implementationReason: string | null = systemBlocker ?? guestBlocker ?? endpointBlocker ?? transportBlocker ?? groupBlocker ?? projectBlocker ?? diskBlocker ?? this.installed.environmentContractReason(
                candidate.provider,
                contract,
                candidate.artifact?.guestOs ?? null,
            ) ?? (contract.startupTools?.length && (mode !== "docker" || candidate.artifact?.guestOs !== "linux" || !candidate.startupToolSession) ? "startup_tools_unsupported" : null);
        const labels: Record<string, unknown> = candidate.labels;
        const supportsAccess: boolean =
            contract.access.protocol === "none" ||
            (network.enforcement !== "docker_bridge" &&
                stringListRequired(
                    caps.supportedAccess,
                    "node access protocols",
                ).includes(contract.access.protocol));
        const storageRevisionIds: string[] = Array.isArray(frozen.storage)
            ? frozen.storage.map(readStorageRevision)
            : [];
        const artifact: CandidateArtifact | null =
            candidate.artifact === null
                ? null
                : this.readCandidateArtifact(candidate.artifact, candidate, contract);
        const verifiedCapabilities: string[] = Object.entries(caps)
            .filter(hasVerifiedCapability)
            .map(readCapabilityName);
        const decision: CandidateDecision = assessCandidate(
            {
                kind: contract.kind,
                ...(contract.guestOs ? { guestOs: contract.guestOs } : {}),
                requiredLabels: contract.requiredLabels,
                requiredCapabilities: contract.requiredCapabilities,
                requested: contract.resources.request,
                scratchEnforcement: contract.resources.scratchEnforcement,
                requiresNetworkVerification:
                    network.mode !== "trusted_nat" &&
                    network.enforcement !== "docker_bridge",
                networkRevisionId,
                storageRevisionIds,
            },
            {
                executionEnabled: this.installed.executionEnabled(mode),
                implementationReason,
                labels,
                architecture: String(candidate.artifact?.architecture ?? null),
                guestOs: String(candidate.artifact?.guestOs ?? null),
                resourceKinds: stringList(caps.resourceKinds),
                architectures: stringList(caps.architectures),
                guestOperatingSystems: stringList(caps.guestOs),
                qualification:
                    mode === "docker"
                        ? {
                                kind: "attestation",
                                valid: this.installed.validAttestedCapability(caps),
                            }
                        : {
                                kind: "expiration",
                                expiresAtMs:
                                    typeof caps.expiresAt === "string"
                                        ? Date.parse(caps.expiresAt)
                                        : Number.NaN,
                            },
                cpuHardLimit: caps.cpuHardLimit === "verified",
                memoryHardLimit: caps.memoryHardLimit === "verified",
                scratchHardLimit: caps.scratchHardLimit === "verified",
                networkPolicyEnforcement: caps.networkPolicyEnforcement === "verified",
                verifiedCapabilities,
                supportsAccess,
                verifiedNetworkRevisionIds: stringList(
                    caps.verifiedNetworkProfileRevisionIds,
                ),
                verifiedStorageRevisionIds: stringList(
                    caps.verifiedStorageProfileRevisionIds,
                ),
                artifact,
            },
            now,
        );
        const environment: CandidateAssessment["environment"] = decision.environmentMatches && requiresEnvironmentBinding(contract, frozen)
            ? await this.observeEnvironment({ candidate, contract, disks, networkRevisionId, network, now, ...(consumerId ? {consumerId} : {}) })
            : undefined;
        if (environment?.blocker)
        {
            decision.reasonCodes.push(environment.blocker);
        }
        const assessed: CandidateAssessment = environment
            ? { ...decision, environmentMatches: environment.supported, matches: decision.matches && environment.supported, environment }
            : decision;
        const tagQuery: CandidateContract["capabilityQuery"] = contract.capabilityQuery;
        if (tagQuery)
        {
            const tags: TagSet = new TagSet(verifiedCapabilities.map(Tag.parse));
            if (!tags.matches(foundationCapabilityQuery(tagQuery)))
            {
                assessed.reasonCodes.push("capability_tags_unavailable");
                return assessed;
            }
        }
        const admission: PlacementAdmission = await this.directory.machineAdmission(
            candidate,
            now,
            contract.resources.request,
        );
        return applyLivePlacement(assessed, {
            connected: candidate.connectionRevisionId !== null,
            powerAvailable: !admission.reasonCodes.includes("machine_power_unavailable"),
            admissionReasons: admission.reasonCodes,
        });
    }

    /**
     * Evaluates the installed combination without applying provider-family rules to its data.
     * @param input - Original accepted requirements and candidate observations.
     * @returns Structural fit, pending prerequisites or a fenced reservation plan.
     */
    private async observeEnvironment(input: EnvironmentPlacementCheck): Promise<NonNullable<CandidateAssessment["environment"]>>
    {
        const facts: EnvironmentPlacementFacts | undefined = await this.installed.observeEnvironment?.(input);
        if (!facts)
        {
            const required: boolean = input.disks?.restoreExecution === "require";
            return {
                supported: false,
                blocker: required ? "execution_restore_unavailable"
                    : input.disks || "checkout" in input.contract ? "environment_placement_unverified" : "accelerator_unsupported",
                ...(required ? { executionReason: input.disks?.execution ? "checkpoint_unverified" : "checkpoint_missing" } : {}),
            };
        }
        return assessEnvironmentPlacement(input.disks, facts, input.candidate.runtimeIdentityId);
    }

    /**
     * Combines the image requirements and the installed access decision.
     * @param artifact - The published artifact and its access recipe.
     * @param candidate - Provider and runtime selected for the placement.
     * @param contract - Accepted resource and access options.
     * @returns Artifact facts for the independent scheduling decision.
     */
    private readCandidateArtifact(
        artifact: PlacementArtifactFacts,
        candidate: Pick<PlacementCandidateFacts, "provider" | "executionMode">,
        contract: CandidateContract,
    ): CandidateArtifact
    {
        const requirements: Record<string, unknown> = artifact.requirements;
        const group: ReturnType<typeof containerGroupFromRequirements> =
            containerGroupFromRequirements(requirements);
        const requiredCapabilities: string[] =
            requirements.requiredCapabilities === undefined
                ? []
                : stringListRequired(
                        requirements.requiredCapabilities,
                        "artifact required capabilities",
                    );
        return {
            minimum: artifact.minimum,
            gateway: group?.gateway.resources,
            requiredCapabilities,
            supportsAccess: this.installed.supportsPlacementArtifactAccess(candidate, contract, artifact),
        };
    }
}

/**
 * Checks the native mount contract used by the existing single-project workspace.
 * @param candidate - Runtime and published guest considered for placement.
 * @param frozen - Original project binding and engine storage selections.
 * @returns Whether this adapter can provision the existing native binding.
 */
function supportsProjectWorkspace(candidate: PlacementCandidateFacts, frozen: Record<string, unknown>): boolean
{
    const workspace: Record<string, unknown> = object(frozen.workspace);
    const backing: unknown = workspace.retainedStorage ?? object(frozen.engineStorage ?? {})[candidate.nodeId];
    if (backing === undefined || !object(backing).backingId ||
        (workspace.retainedRuntimeId !== undefined && workspace.retainedRuntimeId !== candidate.runtimeIdentityId))
    {
        return false;
    }
    const base: unknown = object(workspace.bases)[candidate.nodeId];
    const os: string | undefined = candidate.artifact?.guestOs;
    if (typeof base === "string")
    {
        return candidate.executionMode === "docker" && os === "linux";
    }
    if (base === undefined)
    {
        return false;
    }
    const kind: unknown = object(base).kind;
    return (kind === "tart-raw" && candidate.executionMode === "tart" && os === "macos") ||
        (kind === "hyperv-vhdx" && candidate.executionMode === "hyperv" && os === "windows");
}

/**
 * Checks the native guest family at both admission and reservation.
 * @param candidate - Runtime and published image selected by the existing directory.
 * @returns Whether this guest can join as a tenant workspace.
 */
function supportsGuestNetwork(candidate: PlacementCandidateFacts): boolean
{
    const { provider, executionMode, artifact }: PlacementCandidateFacts = candidate;
    if (executionMode !== provider || !artifact)
    {
        return false;
    }
    if (provider === "tart")
    {
        return artifact.architecture === "arm64" && (artifact.guestOs === "linux" || artifact.guestOs === "macos");
    }
    const bootstrap: unknown = artifact.requirements.bootstrap;
    return provider === "hyperv" && artifact.guestOs === "linux" && artifact.architecture === "amd64" &&
        typeof bootstrap === "object" && bootstrap !== null && "mechanism" in bootstrap &&
        bootstrap.mechanism === "hyperv-guest-bootstrap-v1";
}

/**
 * Extracts the exact storage revision identifier frozen with the accepted request.
 * @param value - One frozen storage record.
 * @returns Its storage profile revision ID.
 */
function readStorageRevision(value: unknown): string
{
    return String(object(value).storageProfileRevisionId);
}

/**
 * Identifies a proof with the persisted verified value.
 * @param entry - Name and value from normalized Node capability evidence.
 * @returns Whether the named capability has verified proof.
 */
function hasVerifiedCapability(entry: [string, unknown]): boolean
{
    return entry[1] === "verified";
}

/**
 * Reads the capability name for the placement input.
 * @param entry - Verified capability field.
 * @returns The original capability name.
 */
function readCapabilityName(entry: [string, unknown]): string
{
    return entry[0];
}

/**
 * Validates that a parsed value is a JSON object.
 * @param value - Parsed field or object to check.
 * @returns The object's fields.
 */
function object(value: unknown): Record<string, unknown>
{
    if (typeof value !== "object" || value === null || Array.isArray(value))
    {
        throw new Error("Expected a JSON object");
    }
    return value as Record<string, unknown>;
}

/**
 * Reads a required list of non-empty strings.
 * @param value - List field to validate.
 * @param label - Field named in an invalid value error.
 * @returns The validated string list.
 */
function stringListRequired(value: unknown, label: string): string[]
{
    if (
        !Array.isArray(value) ||
        !value.every((item: unknown) => typeof item === "string" && item.length > 0)
    )
    {
        throw new Error(`Invalid ${label}`);
    }
    return value;
}

/**
 * Reads a permissive string list from stored capability data.
 * @param value - The stored list field.
 * @returns The complete string list, or an empty list if its shape is invalid.
 */
function stringList(value: unknown): string[]
{
    return Array.isArray(value) &&
        value.every((item: unknown): item is string => typeof item === "string")
        ? value
        : [];
}
