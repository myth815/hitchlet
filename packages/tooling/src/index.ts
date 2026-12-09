import { ToolPackIdSchema, toolPackMountPath, type ToolPackMountReceipt, type ToolPackMountRequest } from "@hitchlet/contracts";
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

/** The release selection offered by the frozen workload. */
export type ToolPackReleaseResolution =
    | {
        /** Legacy tool mounts consult the Controller's configured digest. */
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
 * @returns The session's selection or its legacy capability.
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

/** Durable mount identity and pinned content. */
export interface ToolMountOperation
{
    /** Stable identity for all retries of this mount. */
    readonly operationId: string;
    /** Package content frozen when the mount was first prepared. */
    readonly digest: string;
}

/** Persistence and lease authority required by the tool mount workflow. */
export interface ToolActivationStore
{
    /**
     * Reads the exact owned runtime workload for the approved Lease.
     * @param request - Authenticated owner, Ticket, lease and generation.
     * @returns The exact workload and runtime selected by the current lease.
     */
    readTarget(request: Pick<ToolActivationRequest, "consumerId" | "ticketId" | "leaseId" | "generation">): Promise<ToolPackRuntimeTarget>;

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
}

/** Approved Controller package keys and immutable digests. */
export type ToolPackRegistry = Readonly<Record<string, string>>;

/** Coordinates a retryable tool mount using the supplied authority, ledger and runtime. */
export class ToolPackActivations
{
    /** Callers within this instance share an active attachment for the same durable operation. */
    private readonly inFlight: Map<string, Promise<void>> = new Map<string, Promise<void>>();

    /**
     * Configures tooling for the registered immutable package.
     * @param store - Persistence for mount preparation and confirmation.
     * @param leases - Owner-scoped lease facts.
     * @param usage - Shared Lease policy.
     * @param registry - Approved names and digests.
     * @param attach - Runtime attachment and observation.
     * @param now - Controller clock.
     * @param resolve - Reads platform-specific tool selection from the frozen runtime session.
     */
    public constructor(
        private readonly store: ToolActivationStore,
        private readonly leases: LeaseAccessReadPort,
        private readonly usage: LeaseUsagePort,
        private readonly registry: ToolPackRegistry,
        private readonly attach: AttachToolPackAtRuntime,
        private readonly now: () => number = Date.now,
        private readonly resolve?: ResolveToolPackAtRuntime,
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
        await revalidate();
        await this.mountOnce(target, operation, selected, revalidate);
        await this.store.confirm(command, operation);
        return {
            ticketId, leaseId: command.leaseId, generation: command.generation,
            operationId: operation.operationId, status: "mounted", toolId: selected, digest: operation.digest,
            mountPath: toolPackMountPath(selected),
        };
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
    private async assertLeaseAccessible(request: ToolActivationRequest): Promise<void>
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
    private async assertCurrentTarget(request: ToolActivationRequest, original: ToolPackRuntimeTarget): Promise<void>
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
     * Coalesces concurrent attachment attempts using the same durable operation.
     * @param target - Current workload authorized for the attachment.
     * @param operation - Original mount identity and content digest.
     * @param toolId - Configured package key.
     * @param revalidate - Checks the same Lease and workload before sending.
     */
    private async mountOnce(target: ToolPackRuntimeTarget, operation: ToolMountOperation, toolId: string, revalidate: () => Promise<void>): Promise<void>
    {
        const existing: Promise<void> | undefined = this.inFlight.get(operation.operationId);
        if (existing !== undefined)
        {
            await existing;
            return;
        }
        const pending: Promise<void> = this.attachAndReport(target, operation, toolId, revalidate);
        this.inFlight.set(operation.operationId, pending);
        try
        {
            await pending;
        }
        finally
        {
            this.inFlight.delete(operation.operationId);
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
