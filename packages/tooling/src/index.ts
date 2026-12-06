import type { VsCodeMountReceipt, VsCodeMountRequest } from "@hitchlet/contracts";

/** Original running workload authorized to accept the tool pack. */
export interface VsCodeRuntimeTarget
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
 */
export type MountVsCodeAtRuntime = (target: VsCodeRuntimeTarget, digest: string, operationId: string) => Promise<void>;

/** Owner-scoped tool mount request with its original replay key. */
export interface ToolActivationRequest extends VsCodeMountRequest
{
    /** Authenticated consumer owning the Ticket. */
    readonly consumerId: string;
    /** Ticket containing the asserted active lease. */
    readonly ticketId: string;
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
     * Resolves the live workload under the caller's current authorization.
     * @param request - Authenticated owner, Ticket, lease and generation.
     * @returns The exact workload and runtime selected by the current lease.
     * @remarks Rejects mismatched, revoked, expired, or otherwise ineligible leases.
     */
    authorizeTarget(request: ToolActivationRequest): Promise<VsCodeRuntimeTarget>;

    /**
     * Prepares or reads back the durable mount operation and its pinned package.
     * @param request - Original request identity and replay key.
     * @param target - Workload that owns this mount.
     * @param digest - Package content proposed for a new operation.
     * @returns The original persisted mount operation, including its original digest.
     * @remarks Reuse of an idempotency key with different inputs must fail before attachment.
     */
    prepare(request: ToolActivationRequest, target: VsCodeRuntimeTarget, digest: string): Promise<ToolMountOperation>;

    /**
     * Commits runtime verification and the request receipt after checking the current lease.
     * @param request - Original request identity and replay key.
     * @param operation - The original mount operation just verified by the runtime.
     * @remarks The adapter revalidates authorization and lease validity in the same transaction as confirmation.
     */
    confirm(request: ToolActivationRequest, operation: ToolMountOperation): Promise<void>;
}

const executable: VsCodeMountReceipt["executable"] = "/opt/hitchlet-tools/vscode/bin/code-server";

/** Coordinates a retryable tool mount using the supplied authority, ledger and runtime. */
export class VsCodeTools
{
    /** Callers within this instance share an active attachment for the same durable operation. */
    private readonly inFlight: Map<string, Promise<void>> = new Map<string, Promise<void>>();

    /**
     * Configures tooling for the registered immutable package.
     * @param store - Authority and persistence for mount preparation and confirmation.
     * @param digest - Package digest to use for new mount operations.
     * @param attach - Runtime attachment and observation.
     */
    public constructor(private readonly store: ToolActivationStore, private readonly digest: string, private readonly attach: MountVsCodeAtRuntime)
    {
    }

    /**
     * Prepares, attaches and confirms a package on the owner's original leased workload.
     * @param consumerId - Authenticated consumer.
     * @param ticketId - Ticket owning the workload.
     * @param key - Replay key for the original request.
     * @param request - Lease identity and generation asserted by the caller.
     * @returns The verified and committed mount receipt.
     */
    public async mount(consumerId: string, ticketId: string, key: string, request: VsCodeMountRequest): Promise<VsCodeMountReceipt>
    {
        const command: ToolActivationRequest = { consumerId, ticketId, key, leaseId: request.leaseId, generation: request.generation };
        const target: VsCodeRuntimeTarget = await this.store.authorizeTarget(command);
        const operation: ToolMountOperation = await this.store.prepare(command, target, this.digest);
        await this.mountOnce(await this.store.authorizeTarget(command), operation);
        await this.store.confirm(command, operation);
        return { ticketId, leaseId: command.leaseId, generation: command.generation, operationId: operation.operationId, status: "mounted", executable };
    }

    /**
     * Coalesces concurrent attachment attempts using the same durable operation.
     * @param target - Current workload authorized for the attachment.
     * @param operation - Original mount identity and content digest.
     */
    private async mountOnce(target: VsCodeRuntimeTarget, operation: ToolMountOperation): Promise<void>
    {
        const existing: Promise<void> | undefined = this.inFlight.get(operation.operationId);
        if (existing !== undefined)
        {
            await existing;
            return;
        }
        const pending: Promise<void> = this.attachAndReport(target, operation);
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
     */
    private async attachAndReport(target: VsCodeRuntimeTarget, operation: ToolMountOperation): Promise<void>
    {
        try
        {
            await this.attach(target, operation.digest, operation.operationId);
        }
        catch (error: unknown)
        {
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
        super("VS Code tool mount has not been verified", { cause });
        this.name = "ToolMountUnconfirmed";
    }
}
