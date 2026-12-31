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
    /** Durable Storage handoff that owns the per-slot receipts. */
    readonly handoffId: string;
    /** One write fence shared by the complete set of retained versions. */
    readonly stopPointId: string;
    /** Exact Checkout already available locally, when published. */
    readonly checkoutId: string | null;
    /** Durable ownership and saved-state receipt for execution, when requested. */
    readonly executionReceiptId: string | null;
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

/** Active cleanup and observed original resources supplied to Storage. */
export interface StorageReturnRequest
{
    /** Original lease owner, resolved through the Ticket. */
    readonly ticketId: string;
    /** Original Storage operation key, across later recovery of the native binding. */
    readonly returnOperationId: string;
    /** Cleanup control version, distinct from the original create version in the plan. */
    readonly controlVersion: number;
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
     * @remarks Keep each source safe through partial/unknown results. Completion guarantees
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
 * @returns The frozen selection, or undefined for a discard return.
 */
export function readReturnRetention(value: unknown): ReturnRetention | undefined
{
    if (value === undefined || value === null)
    {
        return undefined;
    }
    if (typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).some((key: string) => !["system", "workspaceSlotIds", "checkout", "retainExecution"].includes(key)))
    {
        throw new Error("Invalid return retention");
    }
    const fields: Partial<Record<keyof ReturnRetention, unknown>> = value;
    const { system = false, workspaceSlotIds = [], checkout = false, retainExecution = false }: typeof fields = fields;
    if (typeof system !== "boolean" || typeof checkout !== "boolean" || typeof retainExecution !== "boolean" ||
        !Array.isArray(workspaceSlotIds) || !workspaceSlotIds.every(nonempty) ||
        new Set<string>(workspaceSlotIds).size !== workspaceSlotIds.length)
    {
        throw new Error("Invalid return retention");
    }
    return system || checkout || retainExecution || workspaceSlotIds.length > 0
        ? { system, workspaceSlotIds: [...workspaceSlotIds].sort(), checkout, retainExecution }
        : undefined;
}

/**
 * Checks a handoff at the point where it authorizes the original cleanup.
 * @param value - Durable or newly reconciled Storage receipt.
 * @param retention - Original frozen selection.
 * @returns The verified receipt shape and requested publication.
 */
export function readStorageReturnReceipt(value: unknown, retention: ReturnRetention): StorageReturnReceipt
{
    if (typeof value !== "object" || value === null || Array.isArray(value))
    {
        throw new Error("Invalid Storage return receipt");
    }
    const fields: Partial<Record<keyof StorageReturnReceipt, unknown>> = value;
    const { handoffId, stopPointId, checkoutId, executionReceiptId, transferredResources }: typeof fields = fields;
    if (!nonempty(handoffId) || !nonempty(stopPointId) ||
        !(nonempty(checkoutId) || checkoutId === null) || (retention.checkout && checkoutId === null) ||
        !(nonempty(executionReceiptId) || executionReceiptId === null) || retention.retainExecution !== (executionReceiptId !== null) ||
        !Array.isArray(transferredResources) || !transferredResources.every(transferredResource))
    {
        throw new Error("Invalid Storage return receipt");
    }
    return {
        handoffId, stopPointId, checkoutId, executionReceiptId,
        transferredResources: transferredResources.map((resource: TransferredResource): TransferredResource => ({ kind: resource.kind, id: resource.id })),
    };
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
