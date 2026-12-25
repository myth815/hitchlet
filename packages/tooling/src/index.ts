import { ToolPackIdSchema, toolPackMountPath, type ToolPackMountReceipt, type ToolPackMountRequest, type ToolPackUnmountRequest, type ToolPackUnmountReceipt } from "@hitchlet/contracts";
import { ApplicationError, conflict, notFound } from "@hitchlet/contracts/application-errors";
import type { LeaseAccessContext, LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { LeaseUsagePort } from "@hitchlet/contracts/lease-environment";
import { isLeaseAccessible } from "@hitchlet/access";

/** Original running workload authorized to accept the tool pack. */
export interface ToolPackRuntimeTarget
{
    /** Allocation that owns the native container. */
    readonly allocationId: string;
    /** Current allocation and lease generation. */
    readonly generation: number;
    /** Full native container identity. */
    readonly containerId: string;
    /** Execution connection used when provisioning this container. */
    readonly connectionRevisionId: string;
    /** Runtime that created the container. */
    readonly runtimeIdentityId: string;
    /** Node that owns the allocation. */
    readonly nodeId: string;
}

/**
 * Attaches and verifies the pinned pack in the original workload namespace.
 * @param target - Authorized running workload.
 * @param digest - Immutable package content identity.
 * @param operationId - Durable identity reused for retries.
 * @param toolId - Configured package key for the dedicated mount point.
 * @param revalidate - Checks the same Lease and workload immediately before sending.
 */
export type AttachToolPackAtRuntime = (target: ToolPackRuntimeTarget, digest: string, operationId: string, toolId: string, revalidate: () => Promise<void>) => Promise<void>;

/**
 * Detaches the tool from the exact active workload.
 * @param target - Original leased workload.
 * @param operationId - Stable detach operation.
 * @param toolId - Approved package key.
 * @param revalidate - Rechecks the same lease before dispatch.
 */
export type DetachToolPackAtRuntime = (
    target: ToolPackRuntimeTarget,
    operationId: string,
    toolId: string,
    revalidate: () => Promise<void>,
) => Promise<void>;

/** Durable detach identity and completion state. */
export interface ToolUnmountOperation
{
    /** Identity reused for every native retry. */
    readonly operationId: string;
    /** Whether the original detach was already confirmed. */
    readonly confirmed: boolean;
}

/** The release selection offered by the frozen workload. */
export type ToolPackReleaseResolution =
    | {
        /** Without a managed session the Controller selects its configured digest. */
        readonly managed: false;
    }
    | {
        /** The session owns release selection for the original workload. */
        readonly managed: true;
        /** The default release digest, or null if the session lacks the tool. */
        readonly digest: string | null;
    };

/**
 * Resolves the default release pinned by the original workload.
 * @param target - Authorized running workload.
 * @param toolId - Tool allowed by the frozen session.
 * @param revalidate - Checks the same Lease and workload before sending.
 * @returns The session's selection or a request to use the Controller registry.
 */
export type ResolveToolPackAtRuntime = (
    target: ToolPackRuntimeTarget,
    toolId: string,
    revalidate: () => Promise<void>,
) => Promise<ToolPackReleaseResolution>;

/** Owner-scoped tool mount request with its original replay key. */
export interface ToolActivationRequest extends ToolPackMountRequest
{
    /** Authenticated consumer owning the Ticket. */
    readonly consumerId: string;
    /** Ticket containing the asserted active lease. */
    readonly ticketId: string;
    /** Registered package to attach. */
    readonly toolId: string;
    /** Original request key within the consumer's tooling scope. */
    readonly key: string;
}

/** Owner, tool, and generation shared by both activation paths. */
export type ToolActivationSubject = Omit<ToolActivationRequest, "key">;

/** An exact unmount is journaled against the mount itself. A keyed unmount also carries a replay key. */
export type ToolDeactivationRequest = ToolActivationSubject & ToolPackUnmountRequest & {
    /** Client-assigned idempotency key for a body-based unmount. */
    readonly key?: string;
};

/** Durable mount identity and pinned content. */
export interface ToolMountOperation
{
    /** Stable identity for all retries of this mount. */
    readonly operationId: string;
    /** Package content frozen when the mount was first prepared. */
    readonly digest: string;
    /** Whether the original mount was already confirmed. */
    readonly confirmed?: boolean;
}

/** Persistence and lease authority required by the tool mount workflow. */
export interface ToolActivationStore
{
    /**
     * Reads the exact owned runtime workload for the approved Lease.
     * @param request - Authenticated owner, Ticket, lease and generation.
     * @returns The exact workload and runtime selected by the current lease.
     */
    readTarget(request: ToolActivationSubject): Promise<ToolPackRuntimeTarget>;

    /**
     * Prepares or reads back the durable mount operation and its pinned package.
     * @param request - Original request identity and replay key.
     * @param target - Workload that owns this mount.
     * @param digest - Package content proposed for a new operation.
     * @returns The original persisted mount operation, including its original digest.
     * @remarks Reuse of an idempotency key with different inputs must fail before attachment.
     */
    prepare(request: ToolActivationRequest, target: ToolPackRuntimeTarget, digest: string): Promise<ToolMountOperation>;

    /**
     * Commits runtime verification and the request receipt after checking the current lease.
     * @param request - Original request identity and replay key.
     * @param operation - The original mount operation just verified by the runtime.
     * @remarks The adapter revalidates authorization and lease validity in the same transaction as confirmation.
     */
    confirm(request: ToolActivationRequest, operation: ToolMountOperation): Promise<void>;
    /**
     * Records an unmount against the original mount.
     * @param request - Owner, lease, and mount operation.
     * @param target - Current authorized workload.
     * @returns Original detach identity, including on replay.
     */
    prepareUnmount?(request: ToolDeactivationRequest, target: ToolPackRuntimeTarget): Promise<ToolUnmountOperation>;
    /**
     * Retires only the mount addressed by the original command.
     * @param request - Owner-scoped unmount request.
     * @param operation - Observed detach identity.
     */
    confirmUnmount?(request: ToolDeactivationRequest, operation: ToolUnmountOperation): Promise<void>;
}

/** Approved Controller package keys and immutable digests. */
export type ToolPackRegistry = Readonly<Record<string, string>>;

/** Coordinates a retryable tool mount using the supplied authority, ledger and runtime. */
export class ToolPackActivations
{
    /** Orders mount and unmount within the same lease and package. */
    private readonly pending: Map<string, Promise<unknown>> = new Map<string, Promise<unknown>>();

    /**
     * Configures tooling for the registered immutable package.
     * @param store - Persistence for mount preparation and confirmation.
     * @param leases - Owner-scoped lease facts.
     * @param usage - Shared Lease policy.
     * @param registry - Approved names and digests.
     * @param attach - Runtime attachment and observation.
     * @param now - Controller clock.
     * @param resolve - Reads platform-specific tool selection from the frozen runtime session.
     * @param detach - Verifies absence in the original workload.
     */
    public constructor(
        private readonly store: ToolActivationStore,
        private readonly leases: LeaseAccessReadPort,
        private readonly usage: LeaseUsagePort,
        private readonly registry: ToolPackRegistry,
        private readonly attach: AttachToolPackAtRuntime,
        private readonly now: () => number = Date.now,
        private readonly resolve?: ResolveToolPackAtRuntime,
        private readonly detach?: DetachToolPackAtRuntime,
    )
    {
    }

    /**
     * Prepares, attaches and confirms a package on the owner's original leased workload.
     * @param consumerId - Authenticated consumer.
     * @param ticketId - Ticket owning the workload.
     * @param toolId - Configured package key.
     * @param key - Replay key for the original request.
     * @param request - Lease identity and generation asserted by the caller.
     * @returns The verified and committed mount receipt.
     */
    public async mount(consumerId: string, ticketId: string, toolId: string, key: string, request: ToolPackMountRequest): Promise<ToolPackMountReceipt>
    {
        const selected: string = ToolPackIdSchema.parse(toolId);
        const command: ToolActivationRequest = { consumerId, ticketId, toolId: selected, key, leaseId: request.leaseId, generation: request.generation };
        return this.serialize(command, () => this.mountOriginal(command));
    }

    /**
     * Executes or reads back a mount receipt.
     * @param command - Owner-scoped mount request.
     * @returns The committed mount receipt.
     */
    private async mountOriginal(command: ToolActivationRequest): Promise<ToolPackMountReceipt>
    {
        const { ticketId, toolId: selected }: ToolActivationRequest = command;
        await this.assertLeaseAccessible(command);
        const target: ToolPackRuntimeTarget = await this.store.readTarget(command);
        const revalidate: () => Promise<void> = this.assertCurrentTarget.bind(this, command, target);
        const resolved: ToolPackReleaseResolution | undefined = await this.resolveRelease(target, selected, revalidate);
        const digest: string | null | undefined = resolved?.managed ? resolved.digest
            : Object.hasOwn(this.registry, selected) ? this.registry[selected] : undefined;
        if (!digest)
        {
            throw conflict("tool_pack_unsupported");
        }
        await revalidate();
        const operation: ToolMountOperation = await this.store.prepare(command, target, digest);
        if (!operation.confirmed)
        {
            await revalidate();
            await this.attachAndReport(target, operation, selected, revalidate);
        }
        await this.store.confirm(command, operation);
        return {
            ticketId, leaseId: command.leaseId, generation: command.generation,
            operationId: operation.operationId, status: "mounted", toolId: selected, digest: operation.digest,
            mountPath: toolPackMountPath(selected),
        };
    }

    /**
     * Unmounts the original activation within the same lease.
     * @param consumerId - Authenticated consumer.
     * @param ticketId - Original Ticket.
     * @param toolId - Approved package.
     * @param key - Original unmount replay key.
     * @param request - Lease, generation, and mount operation.
     * @returns The verified detach receipt.
     */
    public unmount(consumerId: string, ticketId: string, toolId: string, key: string | undefined, request: ToolPackUnmountRequest): Promise<ToolPackUnmountReceipt>
    {
        const command: ToolDeactivationRequest = { ...request, consumerId, ticketId, toolId: ToolPackIdSchema.parse(toolId), ...(key === undefined ? {} : { key }) };
        return this.serialize(command, () => this.unmountOriginal(command));
    }

    /**
     * Applies a new detach or returns its recorded result.
     * @param command - Owner-scoped unmount request.
     * @returns The detach receipt for that activation.
     */
    private async unmountOriginal(command: ToolDeactivationRequest): Promise<ToolPackUnmountReceipt>
    {
        if (!this.detach || !this.store.prepareUnmount || !this.store.confirmUnmount)
        {
            throw conflict("tool_pack_unsupported");
        }
        await this.assertLeaseAccessible(command);
        const target: ToolPackRuntimeTarget = await this.store.readTarget(command);
        const revalidate: () => Promise<void> = this.assertCurrentTarget.bind(this, command, target);
        const operation: ToolUnmountOperation = await this.store.prepareUnmount(command, target);
        if (!operation.confirmed)
        {
            await revalidate();
            try
            {
                await this.detach(target, operation.operationId, command.toolId, revalidate);
            }
            catch (error: unknown)
            {
                if (error instanceof ApplicationError)
                {
                    throw error;
                }
                throw new ToolUnmountUnconfirmed(error);
            }
            await this.store.confirmUnmount(command, operation);
        }
        const { ticketId, leaseId, generation, toolId, mountOperationId }: ToolDeactivationRequest = command;
        return { ticketId, leaseId, generation, toolId, mountOperationId, operationId: operation.operationId, status: "unmounted" };
    }

    /**
     * Keeps actions for one activation slot in explicit order.
     * @param request - Lease and package addressed by the action.
     * @param work - Authorized activation action.
     * @returns The action result.
     */
    private async serialize<T>(request: ToolActivationSubject, work: () => Promise<T>): Promise<T>
    {
        const key: string = JSON.stringify([request.ticketId, request.generation, request.toolId]);
        const previous: Promise<unknown> = this.pending.get(key) ?? Promise.resolve();
        const run: Promise<T> = previous.then(work, work);
        this.pending.set(key, run);
        try
        {
            return await run;
        }
        finally
        {
            if (this.pending.get(key) === run)
            {
                this.pending.delete(key);
            }
        }
    }

    /**
     * Applies the runtime error boundary before pinning a release.
     * @param target - Original leased workload.
     * @param toolId - Requested package identifier.
     * @param revalidate - Checks that the original workload still owns the lease.
     * @returns The platform selection if resolution was configured.
     */
    private async resolveRelease(target: ToolPackRuntimeTarget, toolId: string, revalidate: () => Promise<void>): Promise<ToolPackReleaseResolution | undefined>
    {
        try
        {
            return await this.resolve?.(target, toolId, revalidate);
        }
        catch (error: unknown)
        {
            if (error instanceof ApplicationError)
            {
                throw error;
            }
            throw new ToolMountUnconfirmed(error);
        }
    }

    /**
     * Applies the current Lease usage policy to the owner-scoped contract.
     * @param request - Original Ticket, owner and Lease generation.
     */
    private async assertLeaseAccessible(request: ToolActivationSubject): Promise<void>
    {
        const lease: LeaseAccessContext | undefined = await this.leases.readLeaseAccessContext(request.ticketId, request.consumerId);
        if (lease === undefined)
        {
            throw notFound();
        }
        if (lease.leaseId !== request.leaseId || lease.facts.generation !== request.generation)
        {
            throw conflict("generation_conflict");
        }
        if (!isLeaseAccessible(lease.facts, request.generation, this.now(), this.usage))
        {
            throw conflict("lease_not_accessible");
        }
    }

    /**
     * Verifies the original workload and its lease after asynchronous preparation.
     * @param request - Owner, Lease generation and original Ticket.
     * @param original - Workload bound before preparation.
     */
    private async assertCurrentTarget(request: ToolActivationSubject, original: ToolPackRuntimeTarget): Promise<void>
    {
        const current: ToolPackRuntimeTarget = await this.store.readTarget(request);
        await this.assertLeaseAccessible(request);
        if (current.allocationId !== original.allocationId || current.containerId !== original.containerId ||
            current.connectionRevisionId !== original.connectionRevisionId || current.runtimeIdentityId !== original.runtimeIdentityId ||
            current.nodeId !== original.nodeId || current.generation !== original.generation)
        {
            throw conflict("generation_conflict");
        }
    }

    /**
     * Keeps native attachment failure distinct from a ledger or authorization failure.
     * @param target - Current authorized workload.
     * @param operation - Original mount operation and pinned digest.
     * @param toolId - Configured package key.
     * @param revalidate - Checks the same Lease and workload before sending.
     */
    private async attachAndReport(target: ToolPackRuntimeTarget, operation: ToolMountOperation, toolId: string, revalidate: () => Promise<void>): Promise<void>
    {
        try
        {
            await this.attach(target, operation.digest, operation.operationId, toolId, revalidate);
        }
        catch (error: unknown)
        {
            if (error instanceof ApplicationError)
            {
                throw error;
            }
            throw new ToolMountUnconfirmed(error);
        }
    }
}

/** The runtime has yet to establish the result of the durable mount operation. */
export class ToolMountUnconfirmed extends Error
{
    /**
     * Preserves a diagnostic cause for the host application.
     * @param cause - Runtime failure or uncertain response.
     */
    public constructor(cause: unknown)
    {
        super("Tool pack mount has not been verified", { cause });
        this.name = "ToolMountUnconfirmed";
    }
}

/** Detachment has not yet been established in the original workload. */
export class ToolUnmountUnconfirmed extends Error
{
    /**
     * Preserves the original runtime failure for diagnostics.
     * @param cause - Unknown or incomplete native response.
     */
    public constructor(cause: unknown)
    {
        super("Tool pack unmount has not been verified", { cause });
        this.name = "ToolUnmountUnconfirmed";
    }
}
