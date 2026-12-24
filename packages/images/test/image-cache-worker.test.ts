import { expect, it, vi } from "vitest";
import {
    ImageCacheWorker,
    type ImageCacheOperationStore,
} from "@hitchlet/images";
import type {
    ClaimedImageCacheOperation,
} from "@hitchlet/images";
import type { ImageCacheExecutionPort } from "@hitchlet/images";

/**
 * Exercises a bound image pull through the worker's renewable claim and exact digest checks.
 */
async function reconcilesAnAdmittedPinnedImagePull(): Promise<void>
{
    const operation: ClaimedImageCacheOperation = {
        operationId: "operation-1",
        nodeId: "node-1",
        artifactId: "artifact-1",
        kind: "image-cache.pull",
        ownerToken: "claim-1",
        version: 1,
        attemptCount: 1,
        controllerEpoch: 1,
        runtimeIdentityId: "runtime-1",
        nativeEngineId: "engine-1",
        connectionRevisionId: "connection-1",
        endpointRef: "endpoint-ref-1",
        providerEndpointId: "provider-endpoint-1",
        secretVersionRef: null,
        connectionConfig: {},
        artifactRef: "registry.example/tool@sha256:abc",
        digest: "sha256:abc",
        architecture: "amd64",
        sizeMiB: 10,
        deleteAttempted: false,
        deleteConfirmed: false,
        deleteImageId: null,
    };
    let pulled: boolean = false;
    let renewals: number = 0;
    let readyRecorded: boolean = false;
    const store: ImageCacheOperationStore = {
        claimDue: async (): Promise<readonly ClaimedImageCacheOperation[]> => [operation],
        assertCurrent: async (): Promise<boolean> =>
        {
            renewals++;
            return true;
        },
        pullAllowed: async (): Promise<boolean> => true,
        evictionBlock: async (): Promise<undefined> => undefined,
        recordReady: async (): Promise<boolean> =>
        {
            readyRecorded = true;
            return true;
        },
        recordAbsent: async (): Promise<boolean> => true,
        markDeleteStarted: async (): Promise<boolean> => true,
        markDeleteConfirmed: async (): Promise<boolean> => true,
        finish: async (): Promise<void> => undefined,
        finishKnownFailure: async (): Promise<void> => undefined,
    };
    const provider: ImageCacheExecutionPort = {
        inspectLocal: async () => pulled
            ? {
                presence: "present",
                localRef: operation.digest,
                imageId: "image-1",
                sizeMiB: 10,
                architecture: "amd64",
                os: "linux",
            }
            : { presence: "absent" },
        verifyRegistryManifest: async (): Promise<void> => undefined,
        pullPinned: async (_operation: ClaimedImageCacheOperation, signal: AbortSignal): Promise<void> =>
        {
            await new Promise<void>((resolve: () => void) => setTimeout(resolve, 305_000));
            signal.throwIfAborted();
            pulled = true;
        },
        imageInUse: async (): Promise<boolean> => false,
        removePinned: async (): Promise<void> => undefined,
    };
    const worker: ImageCacheWorker = new ImageCacheWorker(
        store,
        provider,
    );

    vi.useFakeTimers();
    try
    {
        const work: ReturnType<ImageCacheWorker["reconcile"]> = worker.reconcile();
        await vi.advanceTimersByTimeAsync(305_000);
        await expect(work).resolves.toEqual({
            claimed: 1,
            succeeded: 1,
            deferred: 0,
        });
        expect(pulled).toBe(true);
        expect(readyRecorded).toBe(true);
        expect(renewals).toBeGreaterThan(30);
    }
    finally
    {
        vi.useRealTimers();
    }
}

it(
    "a pinned image can pull for longer than five minutes while its claim renews",
    reconcilesAnAdmittedPinnedImagePull,
);
