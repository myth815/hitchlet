import type { ToolPackMountReceipt, ToolPackMountRequest } from "@hitchlet/contracts";
import {
    ToolMountUnconfirmed,
    ToolPackActivations,
    type AttachToolPackAtRuntime,
    type ResolveToolPackAtRuntime,
    type ToolActivationRequest,
    type ToolActivationStore,
    type ToolMountOperation,
    type ToolPackRuntimeTarget,
} from "@hitchlet/tooling";
import type { LeaseAccessContext, LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsageFacts, LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { expect, it, vi, type Mock } from "vitest";

const lease: ToolPackMountRequest = { leaseId: "lease", generation: 1 };
const target: ToolPackRuntimeTarget = {
    allocationId: "allocation",
    generation: 1,
    containerId: "fixture-container",
    connectionRevisionId: "connection",
    runtimeIdentityId: "runtime",
    nodeId: "node",
};

it("recovers a lost reply and shares an in-flight replay without choosing a new operation or content", checkReplay);
it("rechecks authorization after preparation and before attaching", checkRevocationBeforeAttachment);
it("checks the lease again after Runtime credentials become available", checkRevocationBeforeDispatch);
it("rejects a mount when the lease is revoked before confirmation", checkRevocationBeforeConfirmation);

it.each(["arm64", "amd64"])("uses the frozen %s release for the workload instead of the configured digest", async architecture =>
{
    const workload: ToolPackRuntimeTarget = { ...target, nodeId: architecture };
    const store: TestActivationStore = new TestActivationStore(false, workload);
    const attach: Mock<AttachToolPackAtRuntime> = vi.fn<AttachToolPackAtRuntime>().mockResolvedValue(undefined);
    const digest: string = architecture === "arm64" ? "arm-release" : "x86-release";
    const resolve: Mock<ResolveToolPackAtRuntime> = vi.fn<ResolveToolPackAtRuntime>().mockResolvedValue({ managed: true, digest });
    const toolkit: ToolPackActivations = createActivations(store, "configured-release", attach, resolve);
    const result: ToolPackMountReceipt = await toolkit.mount("consumer", "ticket", "git", "same-request", lease);
    expect(resolve).toHaveBeenCalledWith(workload, "git", expect.any(Function));
    expect(attach).toHaveBeenCalledWith(workload, digest, "mount-operation", "git", expect.any(Function));
    expect(result.digest).toBe(digest);
});

it("rejects a missing managed release even when a configured digest exists", async () =>
{
    const store: TestActivationStore = new TestActivationStore();
    const attach: Mock<AttachToolPackAtRuntime> = vi.fn<AttachToolPackAtRuntime>();
    const resolve: ResolveToolPackAtRuntime = async () => ({ managed: true, digest: null });
    const toolkit: ToolPackActivations = createActivations(store, "configured-release", attach, resolve);
    await expect(toolkit.mount("consumer", "ticket", "git", "same-request", lease)).rejects.toMatchObject({ code: "tool_pack_unsupported" });
    expect(attach).not.toHaveBeenCalled();
});

/**

 * Exercises the public tooling export using only the injected ledger and runtime.

 */
async function checkReplay(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore();
    const lost: Error = new Error("native reply lost");
    const first: ToolPackActivations = createActivations(store, "original-digest", vi.fn().mockRejectedValue(lost));
    await expect(first.mount("consumer", "ticket", "git", "same-request", lease)).rejects.toBeInstanceOf(ToolMountUnconfirmed);
    expect(store.confirmations).toBe(0);

    const started: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const finish: PromiseWithResolvers<void> = Promise.withResolvers<void>();
    const attach: Mock<AttachToolPackAtRuntime> = vi.fn<AttachToolPackAtRuntime>(holdAttachment.bind(undefined, started, finish.promise));
    const resumed: ToolPackActivations = createActivations(store, "updated-digest", attach);
    const left: Promise<ToolPackMountReceipt> = resumed.mount("consumer", "ticket", "git", "same-request", lease);
    const right: Promise<ToolPackMountReceipt> = resumed.mount("consumer", "ticket", "git", "same-request", lease);
    await started.promise;
    finish.resolve();
    const receipts: ToolPackMountReceipt[] = await Promise.all([left, right]);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledWith(target, "original-digest", "mount-operation", "git", expect.any(Function));
    expect(receipts[0]).toEqual(receipts[1]);
    expect(receipts[0]).toMatchObject({ ticketId: "ticket", leaseId: "lease", generation: 1, operationId: "mount-operation", status: "mounted", mountPath: "/opt/hitchlet-tools/git" });
    expect(store.confirmations).toBe(2);
}

/**

 * Verifies that revocation during preparation blocks attachment and confirmation.

 */
async function checkRevocationBeforeAttachment(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore(true);
    const attach: Mock<AttachToolPackAtRuntime> = vi.fn<AttachToolPackAtRuntime>().mockResolvedValue(undefined);
    const toolkit: ToolPackActivations = createActivations(store, "digest", attach);
    await expect(toolkit.mount("consumer", "ticket", "git", "same-request", lease)).rejects.toMatchObject({ code: "lease_not_accessible" });
    expect(attach).not.toHaveBeenCalled();
    expect(store.confirmations).toBe(0);
}

/**
 * Revalidates after a delay inside the transport and before any native effect.
 */
async function checkRevocationBeforeDispatch(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore();
    const dispatched: Mock<() => void> = vi.fn<() => void>();
    const toolkit: ToolPackActivations = createActivations(store, "digest", attach);
    await expect(toolkit.mount("consumer", "ticket", "git", "same-request", lease)).rejects.toMatchObject({ code: "lease_not_accessible" });
    expect(dispatched).not.toHaveBeenCalled();
    expect(store.confirmations).toBe(0);

    /**
     * Revokes the lease during asynchronous credential loading.
     * @param target - Original runtime workload.
     * @param digest - Content selected for the mount.
     * @param operationId - Durable operation identity.
     * @param toolId - Registered pack.
     * @param revalidate - Lease check supplied to the transport before send.
     */
    async function attach(target: ToolPackRuntimeTarget, digest: string, operationId: string, toolId: string, revalidate: () => Promise<void>): Promise<void>
    {
        expect({ target, digest, operationId, toolId }).toEqual({ target, digest: "digest", operationId: "mount-operation", toolId: "git" });
        await store.revoke();
        await revalidate();
        dispatched();
    }
}

/**

 * Verifies that a completed native effect cannot bypass the store's final lease check.

 */
async function checkRevocationBeforeConfirmation(): Promise<void>
{
    const store: TestActivationStore = new TestActivationStore();
    const attach: Mock<AttachToolPackAtRuntime> = vi.fn<AttachToolPackAtRuntime>(store.revoke.bind(store));
    const toolkit: ToolPackActivations = createActivations(store, "digest", attach);
    await expect(toolkit.mount("consumer", "ticket", "git", "same-request", lease)).rejects.toBe(store.revoked);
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

/**
 * Composes the tool activation service and independent fixture lease policy.
 * @param store - Fixture ledger and lease reader.
 * @param digest - Content currently registered for the package.
 * @param attach - Native attachment substitute.
 * @param resolve - Optional managed Runtime release lookup.
 * @returns A fresh activation service.
 */
function createActivations(store: TestActivationStore, digest: string, attach: AttachToolPackAtRuntime, resolve?: ResolveToolPackAtRuntime): ToolPackActivations
{
    const usage: LeaseUsagePort = { isUsable };
    return new ToolPackActivations(store, store, usage, { git: digest }, attach, fixtureClock, resolve);
}

/**
 * Applies expiry and first-use rules to the fixture lease.
 * @param facts - Current fixture lease facts.
 * @param now - Fixture time.
 * @returns Whether the fixture lease allows use.
 */
function isUsable(facts: LeaseUsageFacts, now: number): boolean
{
    return facts.state === "active" && facts.claimedAtMs !== null && facts.expiresAtMs !== null && now < facts.expiresAtMs;
}

/**
 * Returns the fixed observation time.
 * @returns Time in Unix milliseconds.
 */
function fixtureClock(): number
{
    return 1000;
}

/**
 * Provides the empty optional access evidence in the fixture.
 * @returns No access material.
 */
function emptyAccess(): null
{
    return null;
}

/** Ledger fixture that preserves the first prepared operation across service instances. */
class TestActivationStore implements ToolActivationStore, LeaseAccessReadPort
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
     * @param workload - Expected platform-specific allocation.
     */
    public constructor(private readonly revokeOnPrepare: boolean = false, private readonly workload: ToolPackRuntimeTarget = target)
    {
    }

    /**
     * Returns the original target while the lease is active.
     * @param request - Command to authorize.
     * @returns The fixture workload identity.
     */
    public async readTarget(request: ToolActivationRequest): Promise<ToolPackRuntimeTarget>
    {
        expect(request).toMatchObject({ consumerId: "consumer", ticketId: "ticket", key: "same-request", ...lease });
        return this.workload;
    }

    /**
     * Reads current scoped lease facts for both authorization checks.
     * @param ticketId - Original Ticket.
     * @param consumerId - Caller owning the Ticket.
     * @returns Current lease context.
     */
    public async readLeaseAccessContext(ticketId: string, consumerId: string): Promise<LeaseAccessContext>
    {
        expect({ ticketId, consumerId }).toEqual({ ticketId: "ticket", consumerId: "consumer" });
        return {
            leaseId: lease.leaseId, leaseVersion: 1, executionMode: "docker", accessSecretRef: null,
            readAcceptedRequest: emptyAccess, readDeliveryAccess: emptyAccess,
            facts: {
                phase: "ready", leaseState: this.active ? "active" : "revoked", desiredState: "present",
                observedState: "running", claimedAtMs: 900, generation: lease.generation,
                expiresAtMs: 10000, storageRevoked: false, networkRevoked: false,
            },
        };
    }

    /**
     * Pins the first package digest and reuses its operation across retries.
     * @param request - Original command and key.
     * @param workload - Target originally authorized for attachment.
     * @param digest - Digest proposed by the current tool service instance.
     * @returns The original mount operation.
     */
    public async prepare(request: ToolActivationRequest, workload: ToolPackRuntimeTarget, digest: string): Promise<ToolMountOperation>
    {
        expect(request.key).toBe("same-request");
        expect(workload).toBe(this.workload);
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
        this.operation = { ...operation, confirmed: true };
    }

    /**

     * Marks the lease revoked while simulating a successfully observed native mount.

     */
    public async revoke(): Promise<void>
    {
        this.active = false;
    }
}
