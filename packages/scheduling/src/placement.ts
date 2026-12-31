import type { PlacementAvailability, PlacementDecision as CandidateDecision } from "@hitchlet/contracts/ticket-admission";

export type { PlacementDecision as CandidateDecision } from "@hitchlet/contracts/ticket-admission";

import type { HostOs, ResourceAmounts, ResourceContract, ResourceKind, VmToolDisk } from "@hitchlet/contracts";
import { hyperVRuntimeFactsSchema, type HyperVRuntimeFacts } from "@hitchlet/contracts/internal";

/**
 * Checks the selected tool disk against one authenticated node cache observation.
 * @param disk - Frozen tool disk requested by this Ticket.
 * @param evidence - Hyper-V cache observation, when the node provides one.
 * @returns The placement blocker or null when this disk is available.
 */
export function toolDiskPlacementBlocker(disk: VmToolDisk, evidence: unknown): string | null
{
    const cache: HyperVRuntimeFacts["toolDiskCache"] = hyperVRuntimeFactsSchema.shape.toolDiskCache.safeParse(evidence).data;
    if (!cache?.digests.includes(disk.digest))
    {
        return "tool_disk_not_cached";
    }
    return disk.mode === "read_only" && !cache.readOnlyShare ? "tool_disk_read_only_share_unavailable" : null;
}

/** Normalized accepted placement criteria and the profile revisions they depend on. */
export interface PlacementRequirements
{
    /** Resource kind the candidate needs to run. */
    readonly kind: ResourceKind;
    /** Requested guest OS, if the caller requires one. */
    readonly guestOs?: HostOs;
    /** Machine labels required by the request. */
    readonly requiredLabels: Readonly<Record<string, string>> | undefined;
    /** Capabilities that must have verified evidence on the node. */
    readonly requiredCapabilities: readonly string[];
    /** Requested CPU, memory, and scratch. */
    readonly requested: ResourceAmounts;
    /** Required scratch enforcement strength. */
    readonly scratchEnforcement: ResourceContract["scratchEnforcement"];
    /** Whether the selected profile requires verified policy enforcement. */
    readonly requiresNetworkVerification: boolean;
    /** Exact authorized network profile revision. */
    readonly networkRevisionId: string;
    /** Exact authorized storage profile revisions. */
    readonly storageRevisionIds: readonly string[];
}

/** Qualified artifact requirements and provider-specific recipe evaluation. */
export interface CandidateArtifact
{
    /** Resource minimum declared by the artifact. */
    readonly minimum: ResourceAmounts;
    /** Resource share consumed by the companion gateway, if configured. */
    readonly gateway: ResourceAmounts | undefined;
    /** Verified node capabilities required by the artifact. */
    readonly requiredCapabilities: readonly string[];
    /** Whether the tested image recipe supports the requested access. */
    readonly supportsAccess: boolean;
}

/** Qualification recorded by an execution adapter. */
interface AttestedQualification
{
    /** Uses attestation rather than a scheduler-controlled expiry. */
    readonly kind: "attestation";
    /** Whether the existing attestation meets the selected requirements. */
    readonly valid: boolean;
}

/** Qualification with a persisted expiry instant. */
interface ExpiringQualification
{
    /** Uses the saved source validity window. */
    readonly kind: "expiration";
    /** Last exclusive instant at which the qualification can be used. */
    readonly expiresAtMs: number;
}

/** Candidate facts projected from a directory, image catalog and capability evidence. */
export interface CandidateEvidence
{
    /** Whether the scheduler can currently use this execution implementation. */
    readonly executionEnabled: boolean;
    /** Incompatibility already reported by the registered execution implementation. */
    readonly implementationReason: string | null;
    /** Labels declared for the parent Machine. */
    readonly labels: Readonly<Record<string, unknown>>;
    /** Selected artifact architecture. */
    readonly architecture: string;
    /** Selected artifact guest OS. */
    readonly guestOs: string;
    /** Environment kinds advertised by the Node. */
    readonly resourceKinds: readonly string[];
    /** Architectures advertised by the Node. */
    readonly architectures: readonly string[];
    /** Guest operating systems advertised by the Node. */
    readonly guestOperatingSystems: readonly string[];
    /** Evidence model used for this candidate's qualification. */
    readonly qualification: AttestedQualification | ExpiringQualification;
    /** Whether CPU enforcement was verified. */
    readonly cpuHardLimit: boolean;
    /** Whether memory enforcement was verified. */
    readonly memoryHardLimit: boolean;
    /** Whether scratch enforcement was verified. */
    readonly scratchHardLimit: boolean;
    /** Whether network policy enforcement was verified. */
    readonly networkPolicyEnforcement: boolean;
    /** Names of reported capabilities whose value was verified. */
    readonly verifiedCapabilities: readonly string[];
    /** Whether the selected node and profile support the requested access. */
    readonly supportsAccess: boolean;
    /** Verified network profile revision identities. */
    readonly verifiedNetworkRevisionIds: readonly string[];
    /** Verified storage profile revision identities. */
    readonly verifiedStorageRevisionIds: readonly string[];
    /** Published artifact evidence for this node, or null when unavailable. */
    readonly artifact: CandidateArtifact | null;
}

/** Current connectivity, power and host admission facts. */
interface LivePlacementEvidence
{
    /** Whether the provider has a current connection for this node. */
    readonly connected: boolean;
    /** Whether the machine is on or can be woken with verified evidence. */
    readonly powerAvailable: boolean;
    /** Additional reasons from the current host capacity and human-use assessment. */
    readonly admissionReasons: readonly string[];
}

/**
 * Evaluates one candidate in the established scheduling reason order.
 * @param requirements - Frozen placement request.
 * @param evidence - Named candidate, qualification and image facts.
 * @param now - Observation time in Unix milliseconds.
 * @returns Placement verdict before current host blockers are merged.
 */
export function assessCandidate(requirements: PlacementRequirements, evidence: CandidateEvidence, now: number): CandidateDecision
{
    const reasons: Set<string> = new Set<string>();
    if (!evidence.executionEnabled)
    {
        reasons.add("execution_mode_disabled");
    }
    if (evidence.implementationReason)
    {
        reasons.add(evidence.implementationReason);
    }
    const labelsMatch: boolean = hasLabels(evidence.labels, requirements.requiredLabels);
    if (!labelsMatch)
    {
        reasons.add("labels_unavailable");
    }
    const artifact: CandidateArtifact | null = evidence.artifact;
    if (artifact === null)
    {
        reasons.add("image_artifact_unavailable");
    }

    const kindMatches: boolean = evidence.resourceKinds.includes(requirements.kind);
    const platformMatches: boolean = evidence.architectures.includes(evidence.architecture)
        && evidence.guestOperatingSystems.includes(evidence.guestOs);
    if (!kindMatches || (artifact !== null && !platformMatches))
    {
        reasons.add("capabilities_unavailable");
    }
    if (evidence.qualification.kind === "attestation")
    {
        if (!evidence.qualification.valid)
        {
            reasons.add("capabilities_unavailable");
        }
    }
    else if (!Number.isFinite(evidence.qualification.expiresAtMs) || evidence.qualification.expiresAtMs <= now)
    {
        reasons.add("capabilities_expired");
    }
    if (!evidence.cpuHardLimit || !evidence.memoryHardLimit
        || (requirements.requiresNetworkVerification && !evidence.networkPolicyEnforcement)
        || (requirements.scratchEnforcement === "required" && !evidence.scratchHardLimit)
        || !includesAll(evidence.verifiedCapabilities, requirements.requiredCapabilities))
    {
        reasons.add("capabilities_unavailable");
    }
    if (!evidence.supportsAccess)
    {
        reasons.add("access_unavailable");
    }
    if (requirements.requiresNetworkVerification && !evidence.verifiedNetworkRevisionIds.includes(requirements.networkRevisionId))
    {
        reasons.add("network_profile_unverified");
    }
    if (!includesAll(evidence.verifiedStorageRevisionIds, requirements.storageRevisionIds))
    {
        reasons.add("storage_profile_unverified");
    }
    if (artifact !== null)
    {
        assessArtifact(artifact, requirements.requested, evidence.verifiedCapabilities, reasons);
    }

    const environmentMatches: boolean = !evidence.implementationReason && artifact !== null
        && (!requirements.guestOs || requirements.guestOs === evidence.guestOs)
        && kindMatches && platformMatches && labelsMatch && evidence.supportsAccess
        && !reasons.has("image_minimum_resources_unmet") && !reasons.has("image_access_unavailable");
    return { matches: reasons.size === 0, environmentMatches, reasonCodes: [...reasons] };
}

/**
 * Appends live blockers without altering the placement or environment verdict.
 * @param decision - Placement and qualification verdict for this candidate.
 * @param live - Latest provider, power and admission facts.
 * @returns Verdict with deduplicated reasons, retaining first occurrence order.
 */
export function applyLivePlacement<Decision extends CandidateDecision>(decision: Decision, live: LivePlacementEvidence): Decision
{
    const reasons: Set<string> = new Set<string>(decision.reasonCodes);
    if (!live.connected)
    {
        reasons.add("provider_connection_unavailable");
    }
    if (!live.powerAvailable)
    {
        reasons.add("machine_power_unavailable");
    }
    for (const reason of live.admissionReasons)
    {
        reasons.add(reason);
    }
    return { ...decision, reasonCodes: [...reasons] };
}

/**
 * Classifies the public advisory availability of a placement search.
 * @param matches - Whether the search found a structurally suitable environment.
 * @param ready - Whether one candidate has no blockers.
 * @returns The established public availability category.
 */
export function availability(matches: boolean, ready: boolean): PlacementAvailability
{
    if (!matches)
    {
        return "unsupported";
    }
    return ready ? "available" : "temporarily_unavailable";
}

/**
 * Applies the artifact resource, proof and access rules.
 * @param artifact - Published artifact under consideration.
 * @param requested - The resource budget requested for the environment.
 * @param verified - Capabilities proven for the placement node.
 * @param reasons - Ordered first-occurrence blockers.
 */
function assessArtifact(artifact: CandidateArtifact, requested: ResourceAmounts, verified: readonly string[], reasons: Set<string>): void
{
    const { minimum, gateway }: CandidateArtifact = artifact;
    if (minimum.cpuMillis > requested.cpuMillis || minimum.memoryMiB > requested.memoryMiB
        || minimum.scratchMiB > requested.scratchMiB
        || (gateway !== undefined && (requested.cpuMillis <= gateway.cpuMillis
            || requested.memoryMiB <= gateway.memoryMiB || requested.scratchMiB < gateway.scratchMiB)))
    {
        reasons.add("image_minimum_resources_unmet");
    }
    if (!includesAll(verified, artifact.requiredCapabilities))
    {
        reasons.add("image_capabilities_unavailable");
    }
    if (!artifact.supportsAccess)
    {
        reasons.add("image_access_unavailable");
    }
}

/**
 * Checks the machine's explicit labels against the accepted labels.
 * @param actual - Current machine labels.
 * @param required - Requested label values.
 * @returns Whether the machine has every required label and value.
 */
function hasLabels(actual: Readonly<Record<string, unknown>>, required: Readonly<Record<string, string>> | undefined): boolean
{
    if (required === undefined)
    {
        return false;
    }
    for (const [name, value] of Object.entries(required))
    {
        if (actual[name] !== value)
        {
            return false;
        }
    }
    return true;
}

/**
 * Checks whether every required proof name occurs in the verified set.
 * @param verified - Names with available proof.
 * @param required - Names this request needs.
 * @returns Whether none of the required proof names is missing.
 */
function includesAll(verified: readonly string[], required: readonly string[]): boolean
{
    for (const name of required)
    {
        if (!verified.includes(name))
        {
            return false;
        }
    }
    return true;
}
