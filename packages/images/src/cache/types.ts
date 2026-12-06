/** Operation requested for a cached container image. */
export type ImageCacheOperationKind = "image-cache.pull" | "image-cache.evict";

/** Machine-readable diagnostic produced by image cache reconciliation. */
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

/** Durable operation receipt exposed by the application storage adapter. */
export type ImageCacheOperationReceipt = Readonly<{
    /** Stable operation identity. */
    operationId: string;
    /** Hitchlet node that owns the cache entry. */
    nodeId: string;
    /** Stable artifact identity. */
    artifactId: string;
    /** Requested cache operation. */
    kind: ImageCacheOperationKind;
    /** Durable operation lifecycle state. */
    state:
        | "planned"
        | "running"
        | "succeeded"
        | "failed"
        | "unknown"
        | "cancelled";
    /** Number of execution attempts. */
    attemptCount: number;
    /** Earliest time at which the operation may be retried. */
    nextCheckAtMs: number;
    /** Last observed cache state, or null before observation. */
    cache: Readonly<{
        /** Desired cache presence. */
        desiredState: "present" | "absent";
        /** Last observed cache presence and operation state. */
        observedState:
            | "missing"
            | "pulling"
            | "ready"
            | "invalid"
            | "evicting"
            | "unknown";
        /** Verified local image reference, if present. */
        localRef: string | null;
        /** Observed image size in mebibytes, if known. */
        sizeMiB: number | null;
        /** Time of the most recent digest verification. */
        digestVerifiedAtMs: number | null;
        /** Time until which the cache entry is pinned. */
        pinnedUntilMs: number | null;
    }> | null;
    /** Last known reason for deferral or failure. */
    diagnostic: ImageCacheDiagnostic | null;
}>;

/** Immutable operation claim fenced to one controller and runtime identity. */
export type ClaimedImageCacheOperation = Readonly<{
    /** Stable operation identity. */
    operationId: string;
    /** Hitchlet node that owns the cache entry. */
    nodeId: string;
    /** Stable artifact identity. */
    artifactId: string;
    /** Requested cache operation. */
    kind: ImageCacheOperationKind;
    /** Claim token required for durable state transitions. */
    ownerToken: string;
    /** Optimistic operation version. */
    version: number;
    /** Number of execution attempts. */
    attemptCount: number;
    /** Controller epoch that issued this claim. */
    controllerEpoch: number;
    /** Runtime identity bound to the operation. */
    runtimeIdentityId: string;
    /** Native engine identity bound to the operation. */
    nativeEngineId: string;
    /** Provider connection revision used for this operation. */
    connectionRevisionId: string;
    /** Application reference to the provider endpoint. */
    endpointRef: string;
    /** Provider-specific endpoint identity. */
    providerEndpointId: string;
    /** Versioned secret reference, if authentication is required. */
    secretVersionRef: string | null;
    /** Non-secret provider connection settings. */
    connectionConfig: Readonly<Record<string, unknown>>;
    /** Registry reference for the artifact. */
    artifactRef: string;
    /** Expected immutable content digest. */
    digest: string;
    /** Target image architecture. */
    architecture: "amd64" | "arm64";
    /** Expected image size in mebibytes, if known. */
    sizeMiB: number | null;
    /** Whether deletion was already attempted. */
    deleteAttempted: boolean;
    /** Whether deletion was confirmed by the provider. */
    deleteConfirmed: boolean;
    /** Image identity captured before a delete attempt. */
    deleteImageId: string | null;
}>;
