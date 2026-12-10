import {
    ImageCachePortError,
    type ImageCacheExecutionPort,
    type LocalImageInspection,
    type PresentLocalImageInspection,
} from "./image-cache-port.js";
import {
    type ClaimedImageCacheOperation,
    type ImageCacheDiagnostic,
} from "./types.js";
import type { ObservationExecution } from "@hitchlet/contracts/observation-execution";

/** Verified local capacity required before a new image pull. */
export type CacheCapacityEvidence = Readonly<{
    /** Confirms the sample came from an accepted host observation. */
    verified: true;
    /** Identity of the capacity evidence. */
    evidenceId: string;
    /** Controller receipt time; remote sample time never gates admission. */
    observedAtMs: number;
    /** Optional remote wall-clock sample retained only for diagnosis. */
    sampledAtMs?: number;
    /** Available host capacity in mebibytes. */
    availableMiB: number;
    /** Capacity required for the image pull in mebibytes. */
    requiredMiB: number;
    /** Required free reserve after the pull in mebibytes. */
    lowWaterMiB: number;
}>;

/**
 * Supplies fresh, host-backed capacity evidence before a new image pull.
 * @param operation - Immutable image-cache operation claim.
 * @returns Verified evidence or undefined when capacity could not be proven.
 */
export type ImageCacheCapacityGuard = (
    operation: ClaimedImageCacheOperation,
) => Promise<CacheCapacityEvidence | undefined>;

/**
 * Durable operation port consumed by the portable image-cache worker.
 * @remarks Conditional state transitions and transactions remain in the backend adapter.
 */
export interface ImageCacheOperationStore
{
    /**
     * Claims due operations for the current worker.
     * @param limit - Maximum number of claims available execution slots can advance.
     * @param onePerEngine - Selects only the first eligible operation from each native Engine.
     * @param occupiedEngines - Native Engines whose earlier operations still run.
     * @returns Immutable claims ready for reconciliation.
     */
    claimDue(limit?: number, onePerEngine?: boolean, occupiedEngines?: readonly string[]): Promise<readonly ClaimedImageCacheOperation[]>;

    /**
     * Confirms that the claim still represents the current operation state.
     * @param operation - Immutable image-cache operation claim.
     * @returns Whether the claim remains current.
     */
    assertCurrent(operation: ClaimedImageCacheOperation): Promise<boolean>;

    /**
     * Confirms that the operation is still admitted to pull an image.
     * @param operation - Immutable image-cache operation claim.
     * @returns Whether image pulling remains admitted.
     */
    pullAllowed(operation: ClaimedImageCacheOperation): Promise<boolean>;

    /**
     * Checks current references that block image eviction.
     * @param operation - Immutable image-cache operation claim.
     * @returns The blocking reference or undefined when eviction may proceed.
     */
    evictionBlock(
        operation: ClaimedImageCacheOperation,
    ): Promise<"cache_referenced" | "image_in_use" | undefined>;

    /**
     * Records a digest-verified local image observation.
     * @param operation - Immutable image-cache operation claim.
     * @param localRef - Verified local image reference.
     * @param sizeMiB - Observed image size in mebibytes.
     * @returns Whether the receipt was committed for this claim.
     */
    recordReady(
        operation: ClaimedImageCacheOperation,
        localRef: string,
        sizeMiB: number,
    ): Promise<boolean>;

    /**
     * Records that the image is absent after an eviction attempt.
     * @param operation - Immutable image-cache operation claim.
     * @returns Whether the receipt was committed for this claim.
     */
    recordAbsent(operation: ClaimedImageCacheOperation): Promise<boolean>;

    /**
     * Durably records the exact image identity before deletion starts.
     * @param operation - Immutable image-cache operation claim.
     * @param imageId - Native image identity selected for deletion.
     * @returns Whether deletion was claimed for this operation.
     */
    markDeleteStarted(
        operation: ClaimedImageCacheOperation,
        imageId: string,
    ): Promise<boolean>;

    /**
     * Confirms that the provider acknowledged the requested deletion.
     * @param operation - Immutable image-cache operation claim.
     * @returns Whether the confirmation was committed for this claim.
     */
    markDeleteConfirmed(operation: ClaimedImageCacheOperation): Promise<boolean>;

    /**
     * Completes an operation in an uncertain or failed state.
     * @param operationId - Durable operation identity.
     * @param ownerToken - Claim token proving ownership of the operation.
     * @param state - Final uncertain operation state.
     * @param code - Safe diagnostic category.
     */
    finish(
        operationId: string,
        ownerToken: string,
        state: "failed" | "unknown",
        code: ImageCacheDiagnostic,
    ): Promise<void>;

    /**
     * Records a known failure and the best verified cache state.
     * @param operation - Immutable image-cache operation claim.
     * @param code - Safe diagnostic category.
     * @param cacheState - Last known cache presence.
     */
    finishKnownFailure(
        operation: ClaimedImageCacheOperation,
        code: ImageCacheDiagnostic,
        cacheState: "missing" | "ready" | "invalid",
    ): Promise<void>;
}

/** Aggregate result of one pass over due image-cache operations. */
export type ImageCacheReconcileResult = Readonly<{
    /** Number of operations claimed. */
    claimed: number;
    /** Number of operations fully reconciled. */
    succeeded: number;
    /** Number of operations that require a later retry or review. */
    deferred: number;
}>;

/**
 * Reconciles digest-pinned image pulls and evictions through injected ports.
 * @remarks The worker owns orchestration; storage and runtime effects remain adapters.
 */
export class ImageCacheWorker
{
    /** Durable operation state and fencing adapter. */
    private readonly store: ImageCacheOperationStore;
    /** Engine ownership for the lifetime of its operation. */
    private readonly activeEngines: Set<string> = new Set<string>();
    /** Serializes durable selection while independent operations run. */
    private claiming: boolean = false;
    /** Fixed-action container runtime adapter. */
    private readonly provider: ImageCacheExecutionPort;
    /** Host-backed capacity evidence adapter. */
    private readonly capacity: ImageCacheCapacityGuard;
    /**
     * Clock used to validate the freshness of capacity receipts.
     * @returns Current time in epoch milliseconds.
     */
    private readonly now: () => number;

    /**
     * Connects the portable worker to durable storage and runtime ports.
     * @param store - Operation storage adapter.
     * @param provider - Fixed-action image runtime adapter.
     * @param capacity - Host-backed capacity evidence provider.
     * @param now - Clock used for evidence freshness checks.
     * @param observations - Optional execution slots for independent native reads.
     */
    public constructor(
        store: ImageCacheOperationStore,
        provider: ImageCacheExecutionPort,
        capacity: ImageCacheCapacityGuard,
        now: () => number = Date.now,
        private readonly observations?: ObservationExecution,
    )
    {
        this.store = store;
        this.provider = provider;
        this.capacity = capacity;
        this.now = now;
    }

    /**
     * Claims and reconciles all operations currently due.
     * @returns Counts of claimed, successful and deferred operations.
     */
    public async reconcile(): Promise<ImageCacheReconcileResult>
    {
        const empty: ImageCacheReconcileResult = { claimed: 0, succeeded: 0, deferred: 0 };
        if (!this.observations)
        {
            if (this.claiming)
            {
                return empty;
            }
            this.claiming = true;
            try
            {
                return await this.reconcileEngine(await this.store.claimDue());
            }
            finally
            {
                this.claiming = false;
            }
        }
        const capacity: number = this.observations.capacity - this.activeEngines.size;
        if (this.claiming || capacity <= 0)
        {
            return empty;
        }

        this.claiming = true;
        const batches: Promise<ImageCacheReconcileResult>[] = [];
        try
        {
            const active: string[] = Array.from(this.activeEngines);
            const operations: readonly ClaimedImageCacheOperation[] = active.length === 0
                ? await this.store.claimDue(capacity, true)
                : await this.store.claimDue(capacity, true, active);
            const engines: Map<string, ClaimedImageCacheOperation[]> = new Map<string, ClaimedImageCacheOperation[]>();
            for (const operation of operations)
            {
                const group: ClaimedImageCacheOperation[] = engines.get(operation.nativeEngineId) ?? [];
                group.push(operation);
                engines.set(operation.nativeEngineId, group);
            }
            for (const [engine, group] of engines)
            {
                this.activeEngines.add(engine);
                batches.push(this.runClaimedEngine(engine, group));
            }
        }
        finally
        {
            this.claiming = false;
        }

        const results: PromiseSettledResult<ImageCacheReconcileResult>[] = await Promise.allSettled(batches);
        const failures: unknown[] = [];
        let claimed: number = 0;
        let succeeded: number = 0;
        let deferred: number = 0;
        for (const result of results)
        {
            if (result.status === "rejected")
            {
                failures.push(result.reason);
                continue;
            }
            claimed += result.value.claimed;
            succeeded += result.value.succeeded;
            deferred += result.value.deferred;
        }
        reportImageCacheFailures(failures);
        return { claimed, succeeded, deferred };
    }

    /**
     * Releases the Engine's slot when its durable claim finishes.
     * @param engine - Native Docker Engine identity.
     * @param operations - Ordered operations claimed for that Engine.
     * @returns Counts for the Engine's completed work.
     */
    private async runClaimedEngine(engine: string, operations: readonly ClaimedImageCacheOperation[]): Promise<ImageCacheReconcileResult>
    {
        try
        {
            return await this.reconcileEngine(operations);
        }
        finally
        {
            this.activeEngines.delete(engine);
        }
    }

    /**
     * Processes cache mutations for one Docker Engine in their original order.
     * @param operations - Ordered claims scoped to the native Engine.
     * @returns Counts of claimed, successful and deferred operations.
     */
    private async reconcileEngine(operations: readonly ClaimedImageCacheOperation[]): Promise<ImageCacheReconcileResult>
    {
        let succeeded: number = 0;
        let deferred: number = 0;
        const failures: unknown[] = [];
        for (const operation of operations)
        {
            try
            {
                const result: "succeeded" | "deferred" = await this.runOne(operation);
                if (result === "succeeded")
                {
                    succeeded++;
                }
                else
                {
                    deferred++;
                }
            }
            catch (error: unknown)
            {
                failures.push(error);
            }
        }
        reportImageCacheFailures(failures);
        return { claimed: operations.length, succeeded, deferred };
    }

    /**
     * Reads a pinned local image through the optional bounded Provider executor.
     * @param operation - Original image and current cache claim.
     * @returns The native image observation.
     */
    private inspectLocal(operation: ClaimedImageCacheOperation): Promise<LocalImageInspection>
    {
        return this.observations
            ? this.observations.run(this.provider.inspectLocal.bind(this.provider, operation))
            : this.provider.inspectLocal(operation);
    }

    /**
     * Reconciles one current operation and persists uncertainty on unexpected errors.
     * @param operation - Immutable image-cache operation claim.
     * @returns Whether the operation completed or needs a later retry.
     */
    private async runOne(
        operation: ClaimedImageCacheOperation,
    ): Promise<"succeeded" | "deferred">
    {
        let evidence: PresentLocalImageInspection | "absent" | "deferred";
        try
        {
            if (!(await this.store.assertCurrent(operation)))
            {
                return "deferred";
            }
            evidence = operation.kind === "image-cache.pull"
                ? await this.pull(operation)
                : await this.evict(operation);
        }
        catch (error: unknown)
        {
            await this.recordRetry(operation, error);
            return "deferred";
        }
        if (evidence === "deferred")
        {
            return "deferred";
        }
        try
        {
            const committed: boolean = evidence === "absent"
                ? await this.store.recordAbsent(operation)
                : await this.store.recordReady(operation, evidence.localRef, evidence.sizeMiB);
            return committed ? "succeeded" : "deferred";
        }
        catch (error: unknown)
        {
            await this.recordRetry(operation, error);
            throw error;
        }
    }

    /**
     * Records a retry on the original claim while preserving both errors if the retry write fails.
     * @param operation - Original image-cache operation.
     * @param error - Original provider or receipt failure.
     */
    private async recordRetry(operation: ClaimedImageCacheOperation, error: unknown): Promise<void>
    {
        const code: ImageCacheDiagnostic = diagnosticFor(error);
        try
        {
            await this.store.finish(operation.operationId, operation.ownerToken, "unknown", code);
        }
        catch (writeError: unknown)
        {
            throw new AggregateError([error, writeError], "Image cache retry could not be recorded");
        }
    }

    /**
     * Pulls or adopts the exact digest after admission and capacity checks.
     * @param operation - Immutable image-cache operation claim.
     * @returns Verified local image or a deferred operation.
     */
    private async pull(
        operation: ClaimedImageCacheOperation,
    ): Promise<PresentLocalImageInspection | "deferred">
    {
        if (!(await this.store.pullAllowed(operation)))
        {
            await this.store.finish(
                operation.operationId,
                operation.ownerToken,
                "unknown",
                "operation_superseded",
            );
            return "deferred";
        }

        let local: LocalImageInspection = await this.inspectLocal(operation);
        if (local.presence === "present")
        {
            if (!matchesClaim(local, operation))
            {
                await this.store.finishKnownFailure(
                    operation,
                    "artifact_verification_failed",
                    "invalid",
                );
                return "deferred";
            }
            await this.provider.verifyRegistryManifest(operation);
            if (
                !(await this.store.assertCurrent(operation)) ||
                !(await this.store.pullAllowed(operation))
            )
            {
                await this.store.finish(
                    operation.operationId,
                    operation.ownerToken,
                    "unknown",
                    "operation_superseded",
                );
                return "deferred";
            }
            return local;
        }

        if (!(await this.store.pullAllowed(operation)))
        {
            await this.store.finishKnownFailure(
                operation,
                "operation_superseded",
                "missing",
            );
            return "deferred";
        }
        const evidence: CacheCapacityEvidence | undefined = await this.capacity(operation);
        if (!validCapacityEvidence(evidence, this.now()))
        {
            await this.store.finishKnownFailure(operation, "capacity_unverified", "missing");
            return "deferred";
        }
        await this.provider.verifyRegistryManifest(operation);
        if (
            !(await this.store.assertCurrent(operation)) ||
            !(await this.store.pullAllowed(operation))
        )
        {
            await this.store.finishKnownFailure(
                operation,
                "operation_superseded",
                "missing",
            );
            return "deferred";
        }
        await this.provider.pullPinned(operation);
        if (!(await this.store.assertCurrent(operation)))
        {
            return "deferred";
        }
        local = await this.inspectLocal(operation);
        if (!matchesClaim(local, operation))
        {
            await this.store.finish(
                operation.operationId,
                operation.ownerToken,
                "unknown",
                "artifact_verification_failed",
            );
            return "deferred";
        }
        return local;
    }

    /**
     * Evicts an unreferenced image and verifies its absence after deletion.
     * @param operation - Immutable image-cache operation claim.
     * @returns Verified absence or a deferred operation.
     */
    private async evict(
        operation: ClaimedImageCacheOperation,
    ): Promise<"absent" | "deferred">
    {
        const local: LocalImageInspection = await this.inspectLocal(operation);
        if (local.presence === "absent" && !operation.deleteAttempted)
        {
            return "absent";
        }
        if (local.presence === "present" && !matchesClaim(local, operation))
        {
            await this.store.finish(
                operation.operationId,
                operation.ownerToken,
                "unknown",
                "artifact_verification_failed",
            );
            return "deferred";
        }
        const block: "cache_referenced" | "image_in_use" | undefined =
            await this.store.evictionBlock(operation);
        if (block)
        {
            await this.recordEvictionBlock(operation, block);
            return "deferred";
        }
        const imageId: string | null =
            local.presence === "present" ? local.imageId : operation.deleteImageId;
        if (!imageId)
        {
            await this.store.finish(
                operation.operationId,
                operation.ownerToken,
                "unknown",
                "provider_error",
            );
            return "deferred";
        }
        if (await this.provider.imageInUse(operation, imageId))
        {
            await this.recordEvictionBlock(operation, "image_in_use");
            return "deferred";
        }
        if (!(await this.store.assertCurrent(operation)))
        {
            return "deferred";
        }
        if (local.presence === "absent" && operation.deleteConfirmed)
        {
            return "absent";
        }
        if (!(await this.store.markDeleteStarted(operation, imageId)))
        {
            const currentBlock: "cache_referenced" | "image_in_use" | undefined =
                await this.store.evictionBlock(operation);
            if (currentBlock !== undefined)
            {
                await this.recordEvictionBlock(operation, currentBlock);
            }
            else
            {
                await this.store.finish(operation.operationId, operation.ownerToken, "unknown", "operation_superseded");
            }
            return "deferred";
        }
        await this.provider.removePinned(operation);
        if (!(await this.store.markDeleteConfirmed(operation)))
        {
            return "deferred";
        }
        if (!(await this.store.assertCurrent(operation)))
        {
            return "deferred";
        }
        if (await this.provider.imageInUse(operation, imageId))
        {
            await this.store.finish(
                operation.operationId,
                operation.ownerToken,
                "unknown",
                "image_in_use",
            );
            return "deferred";
        }
        const after: LocalImageInspection = await this.inspectLocal(operation);
        if (after.presence !== "absent")
        {
            await this.store.finish(
                operation.operationId,
                operation.ownerToken,
                "unknown",
                "provider_error",
            );
            return "deferred";
        }
        return "absent";
    }

    /**
     * Settles a blocked eviction while retaining unknown native delete work for recovery.
     * @param operation - Original claimed eviction.
     * @param blocker - Reference that currently prevents native deletion.
     */
    private async recordEvictionBlock(
        operation: ClaimedImageCacheOperation,
        blocker: "cache_referenced" | "image_in_use",
    ): Promise<void>
    {
        if (operation.deleteAttempted)
        {
            await this.store.finish(operation.operationId, operation.ownerToken, "unknown", blocker);
        }
        else
        {
            await this.store.finishKnownFailure(operation, blocker, "ready");
        }
    }
}

/**
 * Reports cache operation failures once all independent claims have settled.
 * @param failures - Original errors in claim order.
 */
function reportImageCacheFailures(failures: readonly unknown[]): void
{
    if (failures.length === 1)
    {
        throw failures[0];
    }
    if (failures.length > 1)
    {
        throw new AggregateError(failures, "Image cache reconciliation failed");
    }
}

/**
 * Validates whether the local image exactly matches the immutable claim.
 * @param local - Local runtime inspection result.
 * @param operation - Immutable image-cache operation claim.
 * @returns Whether the local result matches digest, architecture and operating system.
 */
function matchesClaim(
    local: LocalImageInspection,
    operation: ClaimedImageCacheOperation,
): local is PresentLocalImageInspection
{
    return (
        local.presence === "present" &&
        local.localRef === operation.digest &&
        local.architecture === operation.architecture &&
        local.os === "linux"
    );
}

/**
 * Validates that capacity evidence is fresh and leaves the configured reserve.
 * @param evidence - Capacity sample supplied for this operation.
 * @param now - Current controller time in epoch milliseconds.
 * @returns Whether the evidence is current and sufficient for this pull.
 */
function validCapacityEvidence(
    evidence: CacheCapacityEvidence | undefined,
    now: number,
): evidence is CacheCapacityEvidence
{
    return (
        !!evidence &&
        evidence.verified === true &&
        evidence.evidenceId.length > 0 &&
        Number.isSafeInteger(evidence.observedAtMs) &&
        evidence.observedAtMs <= now &&
        now - evidence.observedAtMs <= 30_000 &&
        Number.isSafeInteger(evidence.availableMiB) &&
        Number.isSafeInteger(evidence.requiredMiB) &&
        Number.isSafeInteger(evidence.lowWaterMiB) &&
        evidence.availableMiB >= evidence.requiredMiB + evidence.lowWaterMiB &&
        evidence.requiredMiB > 0 &&
        evidence.lowWaterMiB >= 0
    );
}

/**
 * Maps runtime port failures to a stable operation diagnostic.
 * @param error - Thrown provider or port value.
 * @returns Stable diagnostic code for the operation receipt.
 */
function diagnosticFor(error: unknown): ImageCacheDiagnostic
{
    if (!(error instanceof ImageCachePortError))
    {
        return "provider_error";
    }
    switch (error.code)
    {
        case "runtime_identity_mismatch":
        case "connection_revision_unavailable":
        case "artifact_verification_failed":
        case "engine_unavailable":
        case "provider_error":
            return error.code;
    }
}
