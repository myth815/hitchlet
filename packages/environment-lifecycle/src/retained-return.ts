import type { CleanupReceipt, Inspection, OwnedResource, ProvisionPlan } from "@hitchlet/execution-contract";
import type { CleanupCompletion } from "./complete-return.js";

/** Frozen retention selection in the original tenant cleanup intent. */
export interface ReturnRetention
{
    /** Keep a new version of the system disk, including the user directory. */
    readonly system: boolean;
    /** Keep the selected original Workspace slots by stable slot ID. */
    readonly workspaceSlotIds: readonly string[];
    /** Publish a Checkout of the system and every Workspace slot. */
    readonly checkout: boolean;
    /** Preserve execution separately from the disk selection. */
    readonly retainExecution: boolean;
}

/** Native identity of an object that has left the original cleanup's authority. */
export type TransferredResource = Pick<OwnedResource, "kind" | "id">;

/** Storage's durable receipt for a return, after local publication and capacity accounting. */
export interface StorageReturnReceipt
{
    /** Storage's original SaveReceipt, including its persisted per-slot evidence. */
    readonly saveReceipt: Readonly<Record<"operationId" | "stopPointId", string>>;
    /** Original native objects adopted by Storage or saved execution. */
    readonly transferredResources: readonly TransferredResource[];
}

/** Native proof that compute resources no longer belong to the returning lease. */
export type ReturnComputeExit = Readonly<{
    /** Time the original compute assignment was confirmed released. */
    verifiedAtMs: number;
}> & (
    | Readonly<{
        /** Original native readback or durable provider receipt. */
        evidenceRef: string;
    }>
    | Readonly<{
        /** Native absence of each compute object owned by the original lease. */
        destructionReceipts: readonly CleanupReceipt[];
    }>
);

/** Storage can make compute progress while the disk handoff is still unresolved. */
export type StorageReturnProgress =
    | Readonly<{
        /** Storage has committed its receipts and made the original resources safe to reclaim. */
        state: "complete";
        /** Receipt committed before the worker may destroy anything. */
        receipt: StorageReturnReceipt;
        /** Independently verified exit of the original compute assignment. */
        computeExit?: ReturnComputeExit;
    }>
    | Readonly<{
        /** Storage keeps the original resources protected across retries. */
        state: "partial" | "unknown" | "unsupported";
        /** Independently verified exit of the original compute assignment. */
        computeExit?: ReturnComputeExit;
    }>;

/** Identity which Storage binds to the original stopped disk group. */
export interface StorageReturnFence
{
    /** Original Storage save operation, preserved across native cleanup retries. */
    readonly operationId: string;
    /** Original authorized Ticket. */
    readonly ticketId: string;
    /** Original lease fenced before capturing disks. */
    readonly leaseId: string;
    /** Allocation whose original resources are being handed off. */
    readonly allocationId: string;
    /** Allocation generation. */
    readonly generation: number;
    /** Control version frozen when this Storage save was requested. */
    readonly controlVersion: number;
}

/** Active cleanup and observed original resources supplied to Storage. */
export interface StorageReturnRequest
{
    /** Storage save identity and the original lease, frozen at termination. */
    readonly fence: StorageReturnFence;
    /** Identity reserved before a full Checkout or native checkpoint is captured. */
    readonly checkoutId?: string;
    /** Selection frozen in the first termination transaction. */
    readonly retention: ReturnRetention;
    /** Original frozen plan, native resource journal, and current cleanup ownership. */
    readonly plan: ProvisionPlan;
    /** Last validated provider observation, including an unknown outcome. */
    readonly inspection: Inspection;
}

/** Storage return capability installed at the application boundary. */
export interface StorageReturnPort
{
    /**
     * Reconciles the original Storage operation under the current native cleanup claim.
     * @param input - Original selection, native identity and renewable cleanup authority.
     * @returns Persisted Storage handoff and any independent native compute-exit evidence.
     * @remarks Fence old credentials and writes before capturing disks. Keep each source safe
     * through partial/unknown results. Completion guarantees
     * that reclaiming the remaining original resources cannot remove the last retained copy.
     * Include native compute-exit evidence when adopting a VM or container and keep
     * the original allocation's inventory scoped to resources it still owns.
     * Archive delivery runs independently of this local handoff.
     */
    reconcile(input: StorageReturnRequest): Promise<StorageReturnProgress>;
}

/** Evidence to record under the original cleanup claim before proceeding. */
export interface CleanupReturnProgress extends Omit<CleanupCompletion, "cleanupEvidence" | "retiredAccessSecretRef" | "validationId">
{
    /** Tenant only, because its return may have a retained disk selection. */
    readonly ticketId: string;
    /** Storage's immutable result for this claim, if retention has completed. */
    readonly receipt?: StorageReturnReceipt;
    /** Verified exit of every compute assignment for this claim. */
    readonly computeExit?: ReturnComputeExit;
}

/**
 * Decodes the retention portion of the cleanup intent.
 * @param value - Validated command selection or persisted cleanup intent.
 * @param retainExecution - Independent selection of saved execution.
 * @returns The frozen selection, or undefined for a discard return.
 */
export function readReturnRetention(value: unknown, retainExecution: boolean = false): ReturnRetention | undefined
{
    if (value == null || (typeof value === "object" && "mode" in value && value.mode === "discard"))
    {
        return retainExecution ? { system: false, workspaceSlotIds: [], checkout: false, retainExecution } : undefined;
    }
    if (typeof value !== "object" || !("mode" in value))
    {
        throw new Error("Invalid return retention");
    }
    if (value.mode === "checkout")
    {
        return { system: false, workspaceSlotIds: [], checkout: true, retainExecution };
    }
    if (value.mode !== "versions" || !("system" in value) || typeof value.system !== "boolean" ||
        !("workspaceSlotIds" in value) || !Array.isArray(value.workspaceSlotIds) ||
        !value.workspaceSlotIds.every(nonempty) || new Set<string>(value.workspaceSlotIds).size !== value.workspaceSlotIds.length)
    {
        throw new Error("Invalid return retention");
    }
    return { system: value.system, workspaceSlotIds: [...value.workspaceSlotIds].sort(), checkout: false, retainExecution };
}

/**
 * Checks a handoff at the point where it authorizes the original cleanup.
 * @param value - Durable or newly reconciled Storage receipt.
 * @param retention - Original frozen selection.
 * @param operationId - Original Storage operation identifier.
 * @param checkoutId - Preallocated Checkout identifier for this save, if required.
 * @returns The verified receipt shape and requested publication.
 */
export function readStorageReturnReceipt(value: unknown, retention: ReturnRetention, operationId: string, checkoutId?: string): StorageReturnReceipt
{
    if (typeof value !== "object" || value === null || Array.isArray(value))
    {
        throw new Error("Invalid Storage return receipt");
    }
    const fields: Partial<Record<keyof StorageReturnReceipt, unknown>> = value;
    const { saveReceipt, transferredResources }: typeof fields = fields;
    if (!matchesSaveReceipt(saveReceipt, retention, operationId, checkoutId) ||
        !Array.isArray(transferredResources) || !transferredResources.every(transferredResource))
    {
        throw new Error("Invalid Storage return receipt");
    }
    return {
        saveReceipt,
        transferredResources: transferredResources.map((resource: TransferredResource): TransferredResource => ({ kind: resource.kind, id: resource.id })),
    };
}

/**
 * Checks the Storage receipt against the immutable save operation and retention request.
 * @param value - Storage's independently validated SaveReceipt.
 * @param retention - Frozen selection for this return.
 * @param operationId - Original Storage operation ID.
 * @param checkoutId - Original Checkout ID, when the request implies a complete disk group.
 * @returns Whether the evidence covers the original handoff and states the execution outcome.
 */
function matchesSaveReceipt(value: unknown, retention: ReturnRetention, operationId: string, checkoutId: string | undefined): value is StorageReturnReceipt["saveReceipt"]
{
    if (typeof value !== "object" || value === null || !("operationId" in value) || value.operationId !== operationId ||
        !("stopPointId" in value) || !nonempty(value.stopPointId) || !("kind" in value) ||
        !("system" in value) || !("workspaces" in value) || !Array.isArray(value.workspaces) ||
        !value.workspaces.every(workspaceDiskReceipt))
    {
        return false;
    }
    if (!retention.checkout && !retention.retainExecution)
    {
        const slots: string[] = value.workspaces.map((item: Readonly<Record<"slotId", string>>): string => item.slotId).sort();
        return value.kind === "versions" && (retention.system ? diskReceipt(value.system) : value.system === null) &&
            slots.length === retention.workspaceSlotIds.length &&
            slots.every((slotId: string, index: number): boolean => slotId === retention.workspaceSlotIds[index]);
    }
    if (value.kind !== "checkout" || !diskReceipt(value.system) || checkoutId === undefined ||
        !("checkoutId" in value) || value.checkoutId !== checkoutId || !("execution" in value))
    {
        return false;
    }
    const execution: unknown = value.execution;
    if (typeof execution !== "object" || execution === null || !("state" in execution))
    {
        return false;
    }
    if (!retention.retainExecution)
    {
        return execution.state === "not_requested";
    }
    return (execution.state === "retained" && "checkpointId" in execution && nonempty(execution.checkpointId)) ||
        (execution.state === "unavailable" && "reason" in execution && nonempty(execution.reason));
}

/**
 * Checks the reference to an actual immutable disk and receipt in Storage.
 * @param value - Version and receipt pair from the Storage result.
 * @returns Whether a durable disk receipt was supplied.
 */
function diskReceipt(value: unknown): value is object
{
    return typeof value === "object" && value !== null && "versionId" in value && nonempty(value.versionId) &&
        "receiptId" in value && nonempty(value.receiptId);
}

/**
 * Checks the original stable slot associated with a Workspace receipt.
 * @param value - Workspace receipt from the Storage result.
 * @returns Whether the receipt names the captured slot.
 */
function workspaceDiskReceipt(value: unknown): value is Readonly<Record<"slotId", string>>
{
    return diskReceipt(value) && "slotId" in value && nonempty(value.slotId);
}

/**
 * Checks the denormalized key of a transferred original resource.
 * @param value - Stored resource identity from the handoff receipt.
 * @returns Whether the value identifies a resource known by cleanup.
 */
function transferredResource(value: unknown): value is TransferredResource
{
    return typeof value === "object" && value !== null &&
        "id" in value && nonempty(value.id) && "kind" in value &&
        (value.kind === "container" || value.kind === "vm" || value.kind === "volume" || value.kind === "storage_reference");
}

/**
 * Checks a nonempty identifier.
 * @param value - Untrusted persisted value.
 * @returns Whether the value can identify a receipt or slot.
 */
function nonempty(value: unknown): value is string
{
    return typeof value === "string" && value.trim().length > 0;
}
