import type { VsCodeMountReceipt, VsCodeMountRequest } from "@hitchlet/contracts";
import {
    ToolMountUnconfirmed,
    VsCodeTools,
    type MountVsCodeAtRuntime,
    type ToolActivationRequest,
    type ToolActivationStore,
    type ToolMountOperation,
    type VsCodeRuntimeTarget,
} from "@hitchlet/tooling";
import { expect, it, vi, type Mock } from "vitest";

const lease: VsCodeMountRequest = { leaseId: "lease", generation: 1 };
const target: VsCodeRuntimeTarget = {
    allocationId: "allocation",
    generation: 1,
    containerId: "fixture-container",
    connectionRevisionId: "connection",
    runtimeIdentityId: "runtime",
    nodeId: "node",
};

it("recovers a lost reply and shares an in-flight replay without choosing a new operation or content", checkReplay);
it("rechecks authorization after preparation and before attaching", checkRevocationBeforeAttachment);
it("rejects a mount when the lease is revoked before confirmation", checkRevocationBeforeConfirmation);

/**

 * Exercises the public tooling export using only the injected ledger and runtime.

 */
async function checkReplay(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore();
    const lost: Error = new Error("native reply lost");
    const first: VsCodeTools = new VsCodeTools(store, "original-digest", vi.fn().mockRejectedValue(lost));
    await expect(first.mount("consumer", "ticket", "same-request", lease)).rejects.toBeInstanceOf(ToolMountUnconfirmed);
    expect(store.confirmations).toBe(0);

    const started: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const finish: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const attach: Mock<MountVsCodeAtRuntime> = vi.fn<MountVsCodeAtRuntime>(holdAttachment.bind(undefined, started, finish.promise));
    const resumed: VsCodeTools = new VsCodeTools(store, "updated-digest", attach);
    const left: Promise<VsCodeMountReceipt> = resumed.mount("consumer", "ticket", "same-request", lease);
    const right: Promise<VsCodeMountReceipt> = resumed.mount("consumer", "ticket", "same-request", lease);
    await started.promise;
    finish.resolve();
    const receipts: VsCodeMountReceipt[] = await Promise.all([left, right]);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledWith(target, "original-digest", "mount-operation");
    expect(receipts[0]).toEqual(receipts[1]);
    expect(receipts[0]).toMatchObject({ ticketId: "ticket", leaseId: "lease", generation: 1, operationId: "mount-operation", status: "mounted" });
    expect(store.confirmations).toBe(2);
}

/**

 * Verifies that revocation during preparation blocks attachment and confirmation.

 */
async function checkRevocationBeforeAttachment(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore(true);
    const attach: Mock<MountVsCodeAtRuntime> = vi.fn<MountVsCodeAtRuntime>().mockResolvedValue(undefined);
    const toolkit: VsCodeTools = new VsCodeTools(store, "digest", attach);
    await expect(toolkit.mount("consumer", "ticket", "same-request", lease)).rejects.toBe(store.revoked);
    expect(attach).not.toHaveBeenCalled();
    expect(store.confirmations).toBe(0);
}

/**

 * Verifies that a completed native effect cannot bypass the store's final lease check.

 */
async function checkRevocationBeforeConfirmation(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore();
    const attach: Mock<MountVsCodeAtRuntime> = vi.fn<MountVsCodeAtRuntime>(store.revoke.bind(store));
    const toolkit: VsCodeTools = new VsCodeTools(store, "digest", attach);
    await expect(toolkit.mount("consumer", "ticket", "same-request", lease)).rejects.toBe(store.revoked);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(store.confirmations).toBe(0);
}

/**
 * Holds the first verified mount until the test releases its concurrent callers.
 * @param started - Signal observed once the runtime call has been entered.
 * @param finish - Completion signal controlled by the test.
 */
function holdAttachment(started: PromiseWithResolvers<void>, finish: Promise<void>): Promise<void>
{
    started.resolve();
    return finish;
}

/** Ledger fixture that preserves the first prepared operation across service instances. */
class TestActivationStore implements ToolActivationStore
{
    /** Rejects as soon as the fixture lease has been revoked. */
    public readonly revoked: Error = new Error("lease revoked");
    /** Tracks confirmations that survived the lease check. */
    public confirmations: number = 0;
    /** Original operation persisted by this fixture. */
    private operation: ToolMountOperation | undefined;
    /** Current lease accessibility. */
    private active: boolean = true;

    /**
     * Sets up the fixture with optional revocation during preparation.
     * @param revokeOnPrepare - Whether to invalidate the lease after creating its intent.
     */
    public constructor(private readonly revokeOnPrepare: boolean = false)
    {
    }

    /**
     * Returns the original target while the lease is active.
     * @param request - Command to authorize.
     * @returns The fixture workload identity.
     */
    public async authorizeTarget(request: ToolActivationRequest): Promise<VsCodeRuntimeTarget>
    {
        expect(request).toMatchObject({ consumerId: "consumer", ticketId: "ticket", key: "same-request", ...lease });
        if (!this.active)
        {
            throw this.revoked;
        }
        return target;
    }

    /**
     * Pins the first package digest and reuses its operation across retries.
     * @param request - Original command and key.
     * @param workload - Target originally authorized for attachment.
     * @param digest - Digest proposed by the current tool service instance.
     * @returns The original mount operation.
     */
    public async prepare(request: ToolActivationRequest, workload: VsCodeRuntimeTarget, digest: string): Promise<ToolMountOperation>
    {
        expect(request.key).toBe("same-request");
        expect(workload).toBe(target);
        this.operation ??= { operationId: "mount-operation", digest };
        if (this.revokeOnPrepare)
        {
            this.active = false;
        }
        return this.operation;
    }

    /**
     * Confirms only the original operation while the lease is still active.
     * @param request - Original command and key.
     * @param operation - Mount operation used by the runtime.
     */
    public async confirm(request: ToolActivationRequest, operation: ToolMountOperation): Promise<void>
    {
        expect(request.key).toBe("same-request");
        expect(operation).toBe(this.operation);
        if (!this.active)
        {
            throw this.revoked;
        }
        this.confirmations++;
    }

    /**

     * Marks the lease revoked while simulating a successfully observed native mount.

     */
    public async revoke(): Promise<void>
    {
        this.active = false;
    }
}
