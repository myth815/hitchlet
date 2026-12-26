import type {
    AdminDraftVersionView,
    AdminImageAliasView,
    AdminImageVersionSummary,
    AdminValidationHistoryItem,
    DraftArtifactInput,
    ImageDraftInput,
    ImageVersionDraftInput,
} from "@hitchlet/contracts/admin";
import type { ImageValidationRequest } from "@hitchlet/contracts/internal";
import type { RuntimeFactsRequest } from "./runtime-facts.js";

/** Receipt returned after creating an image draft or version. */
export interface DraftCreationReceipt
{
    /** Owning image identity. */
    readonly imageId: string;
    /** New draft version identity. */
    readonly versionId: string;
    /** New artifact identity. */
    readonly artifactId: string;
    /** New version lifecycle state. */
    readonly status: "draft";
    /** Pinned artifact digest. */
    readonly digest: string;
    /** Artifact processor architecture. */
    readonly architecture: "amd64" | "arm64";
}

/** Receipt returned after adding an artifact to an editable draft. */
export interface DraftArtifactReceipt
{
    /** New artifact identity. */
    readonly artifactId: string;
    /** Owning draft version identity. */
    readonly versionId: string;
    /** Pinned artifact digest. */
    readonly digest: string;
    /** Artifact processor architecture. */
    readonly architecture: "amd64" | "arm64";
}

/** Target node and artifact for one cache pull or eviction plan. */
export interface ImageCacheTarget
{
    /** Node owning the cache entry. */
    readonly nodeId: string;
    /** Image artifact being cached or evicted. */
    readonly artifactId: string;
}

/** Identity of a local export managed by a Hyper-V Runtime rather than an OCI cache. */
export interface HyperVTemplateTarget
{
    /** Current runtime binding used to retrieve the live native proof. */
    readonly runtime: RuntimeFactsRequest;
    /** Runtime namespace bound to the node. */
    readonly nativeRuntimeNamespaceId: string;
    /** Template name in the native registry. */
    readonly artifactRef: string;
    /** Digest of the sealed export. */
    readonly digest: string;
    /** Guest processor architecture. */
    readonly architecture: string;
    /** Guest operating system. */
    readonly guestOs: string;
}

/** Image identity receiving a new draft version. */
export interface ImageVersionTarget
{
    /** Existing active image identity. */
    readonly imageId: string;
}

/** Draft version command combining the artifact specification and target image. */
export type CreateImageVersionInput = ImageVersionDraftInput & ImageVersionTarget;

/** Result of planning one cache pull or eviction operation. */
export type ImageCachePlan =
    | Readonly<{
        /** Requested image is already ready on the node. */
        readonly state: "ready";
        /** No new operation was created. */
        readonly operationId: null;
    }>
    | Readonly<{
        /** Operation is queued or already in progress. */
        readonly state: "queued";
        /** Existing or newly created operation identity. */
        readonly operationId: string;
        /** Expected artifact digest, when known. */
        readonly digest?: string | undefined;
    }>
    | Readonly<{
        /** Another operation blocks the requested plan. */
        readonly state: "conflict";
    }>;

/** Requested image cache operation kind. */
export type ImageCacheOperationKind = "image-cache.pull" | "image-cache.evict";

/** Machine-readable image cache diagnostic. */
export type ImageCacheDiagnostic =
    | "runtime_identity_mismatch"
    | "connection_revision_unavailable"
    | "capacity_unverified"
    | "artifact_verification_failed"
    | "engine_unavailable"
    | "image_in_use"
    | "cache_referenced"
    | "operation_superseded"
    | "provider_error";

/** Observed cache state attached to an image cache operation receipt. */
export interface ImageCacheOperationCache
{
    /** Desired cache presence. */
    readonly desiredState: "present" | "absent";
    /** Last observed cache presence and operation state. */
    readonly observedState: "missing" | "pulling" | "ready" | "invalid" | "evicting" | "unknown";
    /** Verified local image reference, if present. */
    readonly localRef: string | null;
    /** Observed image size in mebibytes, if known. */
    readonly sizeMiB: number | null;
    /** Time of the most recent digest verification. */
    readonly digestVerifiedAtMs: number | null;
    /** Time until which the cache entry is pinned. */
    readonly pinnedUntilMs: number | null;
}

/** Durable image cache operation receipt exposed to callers. */
export interface ImageCacheOperationReceipt
{
    /** Stable operation identity. */
    readonly operationId: string;
    /** Node that owns the cache entry. */
    readonly nodeId: string;
    /** Stable artifact identity. */
    readonly artifactId: string;
    /** Requested cache operation. */
    readonly kind: ImageCacheOperationKind;
    /** Durable operation lifecycle state. */
    readonly state: "planned" | "running" | "succeeded" | "failed" | "unknown" | "cancelled";
    /** Number of execution attempts. */
    readonly attemptCount: number;
    /** Earliest time at which the operation may be retried. */
    readonly nextCheckAtMs: number;
    /** Last observed cache state, or null before observation. */
    readonly cache: ImageCacheOperationCache | null;
    /** Last known reason for deferral or failure. */
    readonly diagnostic: ImageCacheDiagnostic | null;
}

/** Draft, version and cache mutation actions for Images. */
export interface ImageDraftAdministrationStore
{
    /**
     * Reads an editable draft version with its artifacts.
     * @param id - Version identity.
     * @returns Draft projection, when the version is draft or validating.
     */
    getDraftVersion(id: string): Promise<AdminDraftVersionView | undefined>;

    /**
     * Creates an image with its first draft version and artifact.
     * @param input - Draft platform, requirements, access and grants.
     * @returns The new draft receipt.
     */
    createDraft(input: ImageDraftInput): Promise<DraftCreationReceipt>;

    /**
     * Appends a draft version to an existing active image.
     * @param input - Target image and draft artifact specification.
     * @returns The new version receipt.
     */
    createVersion(input: CreateImageVersionInput): Promise<DraftCreationReceipt>;

    /**
     * Adds one platform artifact to an editable draft version.
     * @param versionId - Editable draft version identity.
     * @param input - Draft artifact specification.
     * @returns The new artifact receipt.
     */
    addDraftArtifact(versionId: string, input: DraftArtifactInput): Promise<DraftArtifactReceipt>;

    /**
     * Plans a cache pull for one artifact on one node.
     * @param input - Target node and artifact.
     * @returns The cache plan result.
     */
    prewarmImageCache(input: ImageCacheTarget): Promise<ImageCachePlan>;

    /**
     * Plans eviction of one unreferenced verified cache entry.
     * @param input - Target node and artifact.
     * @returns The cache eviction plan.
     */
    planCacheEviction(input: ImageCacheTarget): Promise<ImageCachePlan>;
}

/** Administrator read projections for versions, validation history and aliases. */
export interface ImageAdministrationReadStore
{
    /**
     * Lists image version summaries with their artifacts.
     * @returns All version projections.
     */
    listImageVersions(): Promise<readonly AdminImageVersionSummary[]>;

    /**
     * Lists validation attempts for one image version.
     * @param versionId - Image version identity.
     * @returns Validation history, or undefined when the version does not exist.
     */
    listValidationHistory(versionId: string): Promise<readonly AdminValidationHistoryItem[] | undefined>;

    /**
     * Lists aliases bound to one image.
     * @param imageId - Image identity.
     * @returns Alias receipts, or undefined when the image does not exist.
     */
    listImageAliases(imageId: string): Promise<readonly AdminImageAliasView[] | undefined>;
}

/** Reads one image cache operation receipt. */
export interface ImageCacheReadStore
{
    /**
     * Reads the native template bound to the cache target.
     * @param input - Node and artifact identities.
     * @returns Frozen template identity for a Hyper-V node, if applicable.
     */
    hyperVTemplate(input: ImageCacheTarget): Promise<HyperVTemplateTarget | undefined>;

    /**
     * Reads a cache operation receipt scoped to one node.
     * @param nodeId - Node owning the operation.
     * @param operationId - Operation identity.
     * @returns Receipt, when found for that node.
     */
    operationReceipt(nodeId: string, operationId: string): Promise<ImageCacheOperationReceipt | undefined>;
}

/** Image validation request extended with its frozen version and actor. */
export type ImageValidationScheduleRequest = ImageValidationRequest & {
    /** Immutable version being qualified. */
    readonly versionId: string;
    /** Administrator requesting the qualification. */
    readonly requestedBy: string;
};

/** Receipt returned after scheduling or attempting to schedule a validation. */
export interface ImageValidationScheduleReceipt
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

/** Validation workflow actions used by the administrator service. */
export interface ImageValidationActions
{
    /**
     * Schedules or blocks one validation request.
     * @param input - Frozen validation request and actor.
     * @returns The schedule receipt.
     */
    schedule(input: ImageValidationScheduleRequest): Promise<ImageValidationScheduleReceipt>;

    /**
     * Requests cancellation of one validation.
     * @param id - Validation identity.
     * @returns Completion of the durable cancellation request.
     */
    cancel(id: string): Promise<unknown>;

    /**
     * Reads one validation view.
     * @param id - Validation identity.
     * @returns Stored validation view, when found.
     */
    get(id: string): Promise<unknown>;
}

/** Successful image publication receipt. */
export interface ImagePublicationReceipt
{
    /** Published version identity. */
    readonly versionId: string;
    /** Final publication state. */
    readonly status: "published";
    /** New image version entity revision. */
    readonly entityVersion: number;
}

/** Image alias move receipt. */
export interface ImageAliasReceipt
{
    /** Image owning the alias. */
    readonly imageId: string;
    /** Alias name that was created or moved. */
    readonly alias: string;
    /** Published version bound to the alias. */
    readonly versionId: string;
    /** New alias optimistic version. */
    readonly version: number;
}

/** Image publication actions used by the administrator service. */
export interface ImagePublishingActions
{
    /**
     * Publishes every artifact group of one version with verified evidence.
     * @param versionId - Version being published.
     * @param expectedEntityVersion - Version entity revision observed by the caller.
     * @returns The publication receipt, or undefined when no batch exists.
     */
    publish(versionId: string, expectedEntityVersion: number): Promise<ImagePublicationReceipt | undefined>;

    /**
     * Creates or moves one image alias.
     * @param imageId - Image owning the alias.
     * @param alias - Alias name.
     * @param versionId - Published version bound to the alias.
     * @param expectedVersion - Current alias version, or zero when creating it.
     * @returns The alias receipt.
     */
    moveAlias(imageId: string, alias: string, versionId: string, expectedVersion: number): Promise<ImageAliasReceipt>;
}
