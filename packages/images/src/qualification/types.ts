import type {
    HyperVRuntimeFacts,
    ImageValidationRequest,
    TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import type { z } from "zod";
import { networkDestinationSchema } from "@hitchlet/contracts/internal";
import type { ImageValidationTerminationReason } from "./termination.js";

/** Request accepted for image qualification with its selected immutable version and actor. */
export type ScheduleImageValidation = ImageValidationRequest &
{
    /** Immutable image version to qualify. */
    readonly versionId: string;
    /** Administrator requesting the qualification. */
    readonly requestedBy: string;
};

/** Authorized consumer facts used to evaluate a qualification request. */
export interface ValidationConsumer
{
    /** Consumer identity. */
    readonly id: string;
    /** Parsed authorization policy. */
    readonly authorization: unknown;
    /** Consumer compare-and-swap version. */
    readonly version: number;
    /** Current consumer lifecycle state. */
    readonly status: string;
    /** Consumer role. */
    readonly role: string;
}

/** Network profile and immutable revision selected for qualification. */
export interface ValidationNetworkProfile
{
    /** Network profile identity. */
    readonly id: string;
    /** Current immutable revision, when one is active. */
    readonly currentRevisionId: string | null;
    /** Profile compare-and-swap version. */
    readonly version: number;
    /** Current profile lifecycle state. */
    readonly status: string;
    /** Parsed policy for the selected revision. */
    readonly policy: unknown;
}

/** Storage profile facts used to validate an authorized mount request. */
export interface ValidationStorageProfile
{
    /** Storage profile identity. */
    readonly id: string;
    /** Active or retry-frozen immutable revision. */
    readonly currentRevisionId: string | null;
    /** Profile compare-and-swap version. */
    readonly version: number;
    /** Current profile lifecycle state. */
    readonly status: string;
    /** Storage protocol named by the profile revision. */
    readonly protocol: string;
    /** Parsed, immutable storage configuration. */
    readonly configuration: unknown;
    /** Versioned secret reference required by this profile. */
    readonly secretVersionRef: string | null;
}

/** Typed candidate facts needed to decide whether a node can run a validation. */
export interface ValidationNodeSnapshot
{
    /** Image artifact identity. */
    readonly artifactId: string;
    /** Registered execution backend. */
    readonly backendKind: string;
    /** Environment kind delivered by the backend. */
    readonly environmentKind: string;
    /** Image artifact variant. */
    readonly variant: string;
    /** Provider-specific pinned artifact reference. */
    readonly artifactReference: string;
    /** Parsed image manifest. */
    readonly manifest: unknown;
    /** Parsed provider connection evidence. */
    readonly providerEvidence: unknown;
    /** Parsed node runtime configuration. */
    readonly runtimeConfiguration: unknown;
    /** Immutable image version identity. */
    readonly imageVersionId: string;
    /** Parent image identity. */
    readonly imageId: string;
    /** Current immutable image version state. */
    readonly imageVersionStatus: string;
    /** Image version compare-and-swap version. */
    readonly imageVersionEntityVersion: number;
    /** Guest architecture. */
    readonly architecture: string;
    /** Guest operating system. */
    readonly guestOs: string;
    /** Pinned content digest. */
    readonly contentDigest: string;
    /** Minimum image CPU requirement in millicores. */
    readonly minimumCpuMillis: number;
    /** Minimum image memory requirement in mebibytes. */
    readonly minimumMemoryMiB: number;
    /** Minimum image scratch requirement in mebibytes. */
    readonly minimumScratchMiB: number;
    /** Parsed image requirements. */
    readonly requirements: unknown;
    /** Parsed access recipe. */
    readonly accessRecipe: unknown;
    /** Selected execution node identity. */
    readonly nodeId: string;
    /** Host machine identity. */
    readonly machineId: string;
    /** Capacity pool identity. */
    readonly poolId: string;
    /** Runtime identity bound to the execution node. */
    readonly runtimeIdentityId: string;
    /** Native provider namespace identity. */
    readonly nativeRuntimeNamespaceId: string;
    /** Provider connection identity. */
    readonly providerConnectionId: string;
    /** Immutable provider connection revision. */
    readonly connectionRevisionId: string;
    /** Current node admission state. */
    readonly nodeAdmission: string;
    /** Latest node health state. */
    readonly nodeHealth: string;
    /** Controller receipt time for the latest node observation. */
    readonly nodeObservedAtMs: number | null;
    /** Node compare-and-swap version. */
    readonly nodeVersion: number;
    /** Parsed, attested node capabilities. */
    readonly capabilities: unknown;
    /** Host machine architecture. */
    readonly machineArchitecture: string;
    /** Host machine operating system. */
    readonly machineHostOs: string;
    /** Current machine admission state. */
    readonly machineAdmission: string;
    /** Current observed host power state. */
    readonly machinePower: string;
    /** Whether the machine is locally controlled. */
    readonly machineSource: string;
    /** Machine compare-and-swap version. */
    readonly machineVersion: number;
    /** Whether the selected provider connection is enabled. */
    readonly connectionEnabled: boolean;
    /** Provider connection compare-and-swap version. */
    readonly connectionVersion: number;
    /** Pool compare-and-swap version. */
    readonly poolVersion: number;
    /** Installation that owns the controller and runtime identity. */
    readonly installationId: string;
}

/** Platform deny revision associated with a qualification decision. */
export interface ValidationDenyRevision
{
    /** Immutable deny revision identity. */
    readonly id: string;
    /** Parsed management deny rules, preserving their contract shape. */
    readonly managementDenyRules: unknown;
}

/** Read-only business snapshot assembled by the persistence adapter. */
export interface ImageValidationContext
{
    /** Authorized administrator, if present. */
    readonly consumer: ValidationConsumer | undefined;
    /** Requested network profile, if present. */
    readonly network: ValidationNetworkProfile | undefined;
    /** Requested storage profiles, keyed by profile identity. */
    readonly storageProfiles: ReadonlyMap<string, ValidationStorageProfile | undefined>;
    /** Matching image and execution node, if present. */
    readonly target: ValidationNodeSnapshot | undefined;
    /** Current platform network deny revision, if present. */
    readonly deny: ValidationDenyRevision | undefined;
}

/** Authorized storage binding frozen into an accepted validation contract. */
export interface ValidationStorageBinding
{
    /** Selected storage profile. */
    readonly storageProfileId: string;
    /** Selected immutable storage profile revision. */
    readonly storageProfileRevisionId: string;
    /** Profile version used for the admission compare-and-swap. */
    readonly profileVersion: number;
    /** Storage protocol. */
    readonly protocol: string;
    /** Approved source reference. */
    readonly sourceReference: string;
    /** Authorized subpath within the profile. */
    readonly authorizedSubpath: string;
    /** Guest mount path. */
    readonly mountPath: string;
    /** Requested mount access mode. */
    readonly mode: "read_only" | "read_write";
    /** Frozen secret version reference, when required. */
    readonly secretVersionReference: string | null;
}

/** Durable identities reserved for one validation scheduling attempt. */
export interface ValidationIds
{
    /** Validation record identity. */
    readonly validationId: string;
    /** Internal allocation identity. */
    readonly allocationId: string;
    /** Capacity claim identity. */
    readonly claimId: string;
    /** Provision operation identity. */
    readonly operationId: string;
}

/** Semantic command supplied to the atomic scheduling adapter. */
export interface PersistImageValidationSchedule
{
    /** Validated administrator request. */
    readonly request: ScheduleImageValidation;
    /** Read snapshot and compare-and-swap fences used for admission. */
    readonly context: ImageValidationContext;
    /** Authorized storage bindings frozen into the contract. */
    readonly bindings: readonly ValidationStorageBinding[];
    /** Accepted immutable validation contract. */
    readonly contract: Readonly<Record<string, unknown>>;
    /** Stable reason when the request is recorded but cannot be reserved. */
    readonly blockReason: string | null;
    /** Identities for the validation and its possible reservation. */
    readonly ids: ValidationIds;
    /** Controller time used by the acceptance transaction. */
    readonly now: number;
    /** Existing or newly approved validation deadline. */
    readonly deadlineMs: number;
    /** Whether this command resumes an existing blocked validation. */
    readonly retry?: boolean;
}

/** A blocked validation read for retry by the application service. */
export interface BlockedImageValidation
{
    /** Existing validation identity. */
    readonly id: string;
    /** Accepted contract retained by the original request. */
    readonly acceptedContract: Readonly<Record<string, unknown>>;
    /** Original validation deadline. */
    readonly deadlineMs: number;
}

/**
 * Persistence operations required by the image validation capability.
 * @remarks The adapter owns SQL, conditional writes and scheduling transactions.
 */
export interface ImageValidationStore
{
    /**
     * Reads the semantic snapshot needed to evaluate the request.
     * @param input - Validated administrator request.
     * @returns Current consumer, profile, image and node facts.
     */
    loadContext(input: ScheduleImageValidation): Promise<ImageValidationContext>;

    /**
     * Loads the immutable network revision frozen by an existing validation.
     * @param revisionId - Original network revision identity.
     * @returns Frozen network profile facts, if still available.
     */
    frozenNetwork(revisionId: string): Promise<ValidationNetworkProfile | undefined>;

    /**
     * Loads an immutable storage revision frozen by an existing validation.
     * @param profileId - Original storage profile identity.
     * @param revisionId - Original storage revision identity.
     * @returns Frozen storage profile facts, if still available.
     */
    frozenStorage(profileId: string, revisionId: string): Promise<ValidationStorageProfile | undefined>;

    /**
     * Records admission and reservation as one transaction.
     * @param input - Semantic scheduling command and its observed fences.
     * @returns Whether capacity was reserved and whether a fence conflicted.
     */
    persistSchedule(input: PersistImageValidationSchedule): Promise<{
        /** Whether the allocation and claim were reserved. */
        readonly reserved: boolean;
        /** Whether admission or authorization changed during the transaction. */
        readonly reservationConflict: boolean;
    }>;

    /**
     * Lists blocked validations that retain no allocation.
     * @returns Existing blocked validations in retry order.
     */
    blockedRuns(): Promise<readonly BlockedImageValidation[]>;

    /**
     * Persists that a blocked validation remains unavailable.
     * @param id - Existing validation identity.
     * @param now - Controller observation time.
     * @returns Completion of the durable blocked-state update.
     */
    noteBlocked(id: string, now: number): Promise<unknown>;

    /**
     * Starts cancellation or revocation for an existing validation.
     * @param id - Validation identity.
     * @param reason - Stable termination reason.
     * @returns Completion of the durable termination request.
     */
    terminate(id: string, reason: ImageValidationTerminationReason): Promise<unknown>;

    /**
     * Expires due validations and schedules required cleanup.
     * @param now - Controller time in epoch milliseconds.
     * @returns Number of due validations processed.
     */
    expireDue(now: number): Promise<number>;

    /**
     * Reads the external validation view by its durable identity.
     * @param id - Validation identity.
     * @returns Existing validation view, if present.
     */
    getValidation(id: string): Promise<unknown>;
}

/** Execution backends available to validation scheduling. */
export type ImageValidationExecutionMode = "simulator" | "portainer" | "tart" | "hyperv";

/** Process selection controlling which backends may accept new validation work. */
export type ImageValidationExecutionSelection = ImageValidationExecutionMode | "disabled" | readonly ImageValidationExecutionMode[];

/** Decoded network egress rule used in a validation policy. */
export type ValidationEgressDestination = z.infer<typeof networkDestinationSchema>;

/** Scheduling receipt returned to the image validation workflow. */
export interface ImageValidationReceipt
{
    /** Durable validation identity. */
    readonly validationId: string;
    /** Reserved allocation identity, if capacity was accepted. */
    readonly allocationId: string | null;
    /** Provision operation identity, if capacity was accepted. */
    readonly operationId: string | null;
    /** Durable validation lifecycle state. */
    readonly state: "queued";
    /** Whether this request entered the queue or was blocked. */
    readonly scheduler: "queued" | "blocked";
    /** Stable reason when the request could not be reserved. */
    readonly blockReason: string | null;
    /** Initial outcome before execution completes. */
    readonly testOutcome: "pending";
    /** Initial cleanup state before execution completes. */
    readonly cleanupStatus: "pending";
    /** Validation deadline in epoch milliseconds. */
    readonly deadlineMs: number;
}

/** Original identity and frozen contract used to retry a blocked validation. */
export interface RetryImageValidation
{
    /** Existing validation identity. */
    readonly id: string;
    /** Previously accepted immutable contract. */
    readonly contract: Record<string, unknown>;
    /** Original validation deadline. */
    readonly deadlineMs: number;
}

/** Provider request used to collect Tart runtime evidence. */
export interface TartRuntimeFactsRequest
{
    /** Installation owning the controller. */
    readonly installationId: string;
    /** Runtime identity whose state is inspected. */
    readonly runtimeIdentityId: string;
    /** Immutable provider connection revision. */
    readonly connectionRevisionId: string;
    /** Selected node identity. */
    readonly nodeId: string;
    /** Decoded runtime configuration. */
    readonly config: Readonly<Record<string, unknown>>;
}

/** Provider request used to collect Hyper-V runtime evidence. */
export interface HyperVRuntimeFactsRequest
{
    /** Installation owning the controller. */
    readonly installationId: string;
    /** Runtime identity whose state is inspected. */
    readonly runtimeIdentityId: string;
    /** Immutable provider connection revision. */
    readonly connectionRevisionId: string;
    /** Selected node identity. */
    readonly nodeId: string;
    /** Decoded runtime configuration. */
    readonly config: Readonly<Record<string, unknown>>;
}

/** Expected image evidence used to compare a provider observation. */
export interface ValidationProofExpectation
{
    /** Native provider namespace. */
    readonly nativeRuntimeNamespaceId: string;
    /** Provider-pinned image artifact reference. */
    readonly artifactRef: string;
    /** Immutable image digest. */
    readonly digest: string;
    /** Guest architecture. */
    readonly architecture: string;
    /** Guest operating system. */
    readonly guestOs: string;
}

/** Provider-specific semantic comparison functions used by validation. */
export interface ValidationProofMatchers
{
    /** Compares a Tart observation with the selected image.
     * @param facts - Collected provider runtime facts.
     * @param expected - Image selection to verify.
     * @returns Whether the provider facts prove the selected image.
     */
    tart(facts: TartRuntimeFacts, expected: ValidationProofExpectation): boolean;

    /** Compares a Hyper-V observation with the selected image.
     * @param facts - Collected provider runtime facts.
     * @param expected - Image selection to verify.
     * @returns Whether the provider facts prove the selected image.
     */
    hyperV(facts: HyperVRuntimeFacts, expected: ValidationProofExpectation): boolean;
}

/** Minimum resources required by the selected immutable image. */
export interface ImageMinimumResources
{
    /** Required CPU in millicores. */
    readonly cpuMillis: number;
    /** Required memory in mebibytes. */
    readonly memoryMiB: number;
    /** Required scratch space in mebibytes. */
    readonly scratchMiB: number;
}

/** Whether the scheduling transaction reserved capacity and all fences held. */
export interface ImageValidationReservation
{
    /** Whether allocation and capacity claim were reserved. */
    readonly reserved: boolean;
    /** Whether admission or authorization changed during the transaction. */
    readonly reservationConflict: boolean;
}

/** Storage-binding shape embedded in the durable validation contract. */
export interface AcceptedValidationStorageBinding
{
    /** Selected storage profile identity. */
    readonly storageProfileId: string;
    /** Selected immutable storage revision identity. */
    readonly storageProfileRevisionId: string;
    /** Profile version used for the admission compare-and-swap. */
    readonly profileVersion: number;
    /** Storage protocol. */
    readonly protocol: string;
    /** Approved source reference. */
    readonly sourceRef: string;
    /** Authorized subpath within the profile. */
    readonly authorizedSubpath: string;
    /** Guest mount path. */
    readonly mountPath: string;
    /** Requested mount access mode. */
    readonly mode: "read_only" | "read_write";
    /** Frozen secret version reference, when required. */
    readonly secretVersionRef: string | null;
}

/** Runtime storage grant issued for one accepted binding. */
export interface ValidationStorageGrant
{
    /** Grant identity scoped to the validation and binding index. */
    readonly grantId: string;
    /** Immutable grant revision. */
    readonly grantRevision: number;
    /** Selected immutable storage revision. */
    readonly storageProfileRevisionId: string;
    /** Storage protocol. */
    readonly protocol: string;
    /** Approved source reference. */
    readonly approvedSourceRef: string;
    /** Authorized subpath within the profile. */
    readonly authorizedSubpath: string;
    /** Guest mount path. */
    readonly mountPath: string;
    /** Requested mount access mode. */
    readonly mode: "read_only" | "read_write";
    /** Frozen secret version reference, when required. */
    readonly secretVersionReference: string | null;
}
