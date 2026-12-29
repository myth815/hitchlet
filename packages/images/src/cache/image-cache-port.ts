import type { ClaimedImageCacheOperation } from "./types.js";

/** Result of inspecting an image reference on a runtime. */
/** Local image facts narrowed after its presence was verified. */
export interface PresentLocalImageInspection
{
    /** Indicates a local image was found. */
    presence: "present";
    /** Local immutable reference reported by the image engine. */
    localRef: string;
    /** Native image identity used for in-use checks and deletion. */
    imageId: string;
    /** Observed image size in mebibytes. */
    sizeMiB: number;
    /** Runtime architecture reported for the image. */
    architecture: string;
    /** Operating system recorded in the image manifest. */
    os: string;
}

/** Result of inspecting an image reference on a runtime. */
export type LocalImageInspection =
    | Readonly<{
        /** Indicates no matching local image exists. */
        presence: "absent";
    }>
    | Readonly<PresentLocalImageInspection>;

/**
 * Fixed-action runtime port used by the cache worker.
 * @remarks It exposes no generic command payload; each method has a bounded action.
 */
export interface ImageCacheExecutionPort
{
    /**
     * Inspects the exact digest on the claimed runtime.
     * @param op - Immutable image operation claim.
     * @returns The matching image facts or an absent result.
     */
    inspectLocal(op: ClaimedImageCacheOperation): Promise<LocalImageInspection>;

    /**
     * Verifies registry metadata against the claimed immutable digest.
     * @param op - Immutable image operation claim.
     */
    verifyRegistryManifest(op: ClaimedImageCacheOperation): Promise<void>;

    /**
     * Pulls only the pinned image identified by the operation claim.
     * @param op - Immutable image operation claim.
     * @param signal - Lifetime of the renewable cache claim.
     */
    pullPinned(op: ClaimedImageCacheOperation, signal: AbortSignal): Promise<void>;

    /**
     * Checks whether the exact native image identity is in use.
     * @param op - Immutable image operation claim.
     * @param imageId - Native image identity to check.
     * @returns Whether the runtime currently uses this image.
     */
    imageInUse(op: ClaimedImageCacheOperation, imageId: string): Promise<boolean>;

    /**
     * Removes only the pinned image bound to the native identity selected for deletion.
     * @param op - Immutable image operation claim.
     * @param imageId - Native image identity recorded before deletion.
     * @returns An in-use blocker when the runtime proves no delete was issued.
     */
    removePinned(op: ClaimedImageCacheOperation, imageId: string): Promise<"image_in_use" | void>;
}

/** Error returned by a runtime operation with a stable diagnostic code. */
export class ImageCachePortError extends Error
{
    /** Diagnostic category suitable for a durable operation receipt. */
    public readonly code:
        | "runtime_identity_mismatch"
        | "connection_revision_unavailable"
        | "artifact_verification_failed"
        | "engine_unavailable"
        | "provider_error";

    /**
     * Creates a provider failure without exposing provider credentials.
     * @param code - Stable diagnostic category.
     * @param message - Safe diagnostic message.
     */
    public constructor(
        code:
            | "runtime_identity_mismatch"
            | "connection_revision_unavailable"
            | "artifact_verification_failed"
            | "engine_unavailable"
            | "provider_error",
        message: string,
    )
    {
        super(message);
        this.name = "ImageCachePortError";
        this.code = code;
    }
}
