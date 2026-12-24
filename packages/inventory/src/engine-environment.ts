import type {
    EngineEnvironmentReceipt,
    EngineEnvironmentRequest,
} from "@hitchlet/contracts/admin";

/** Frozen request and engine state for one host environment operation. */
export interface EngineEnvironmentIntent
{
    /** Administrator who submitted the environment request. */
    readonly actor: string;
    /** Original frozen environment request. */
    readonly request: EngineEnvironmentRequest;
    /** Stable ticket idempotency key for the original submission. */
    readonly ticketKey: string;
    /** Whether the workflow may start a missing engine again. */
    readonly retryEngine: boolean;
    /** Provider selected for the target engine. */
    readonly provider?: "docker" | "tart" | "hyperv" | undefined;
}

/** Claimed environment operation with its frozen intent and receipt. */
export interface EngineEnvironmentEntry
{
    /** Frozen operation intent. */
    readonly intent: EngineEnvironmentIntent;
    /** Current durable receipt. */
    readonly receipt: EngineEnvironmentReceipt;
}

/** Current admission eligibility of one selected host and node. */
export interface EngineEnvironmentTarget
{
    /** Machine admission state. */
    readonly machineAdmission: "enabled" | "draining" | "disabled";
    /** Node admission state, when the node exists on this machine. */
    readonly nodeAdmission: "enabled" | "draining" | "disabled" | null;
}

/** Persistence actions for host-scoped environment operations. */
export interface EngineEnvironmentStore
{
    /**
     * Lists recent environment operations for one actor and machine.
     * @param actor - Administrator who owns the requests.
     * @param machineId - Machine scope.
     * @returns Receipts in newest-first order.
     */
    list(actor: string, machineId: string): Promise<readonly EngineEnvironmentReceipt[]>;

    /**
     * Reads one environment receipt scoped to its actor and machine.
     * @param actor - Administrator who owns the request.
     * @param machineId - Machine scope.
     * @param id - Operation identity.
     * @returns Receipt, when found and owned.
     */
    get(actor: string, machineId: string, id: string): Promise<EngineEnvironmentReceipt | undefined>;

    /**
     * Creates or replays one durable environment request.
     * @param actor - Administrator submitting the request.
     * @param machineId - Machine scope.
     * @param id - Operation identity.
     * @param request - Frozen environment request.
     * @param now - Current controller time.
     * @returns The durable receipt.
     */
    create(
        actor: string,
        machineId: string,
        id: string,
        request: EngineEnvironmentRequest,
        now: number,
    ): Promise<EngineEnvironmentReceipt>;

    /**
     * Resets a failed operation for retry.
     * @param actor - Administrator owning the request.
     * @param machineId - Machine scope.
     * @param id - Operation identity.
     * @param now - Current controller time.
     * @returns The retried receipt.
     */
    retry(actor: string, machineId: string, id: string, now: number): Promise<EngineEnvironmentReceipt>;

    /**
     * Selects environment operations ready for reconciliation.
     * @param now - Current controller time.
     * @returns Due operation identities in reconciliation order.
     */
    due(now: number): Promise<readonly string[]>;

    /**
     * Claims one due environment operation for a worker owner.
     * @param id - Operation identity.
     * @param owner - Claim token for this reconciliation pass.
     * @param now - Current controller time.
     * @returns Claimed entry, or undefined when another worker owns it.
     */
    claim(id: string, owner: string, now: number): Promise<EngineEnvironmentEntry | undefined>;

    /**
     * Reads admission eligibility for the selected host and node.
     * @param actor - Administrator owning the request.
     * @param machineId - Machine scope.
     * @param nodeId - Selected node identity, when known.
     * @param provider - Selected provider family.
     * @returns Target admission facts, when the target is eligible.
     */
    target(
        actor: string,
        machineId: string,
        nodeId: string | null,
        provider: "docker" | "tart" | "hyperv",
    ): Promise<EngineEnvironmentTarget | undefined>;

    /**
     * Commits receipt and intent changes under the original claim.
     * @param saved - Claimed entry with updated receipt or intent.
     * @param owner - Claim token owning the operation.
     * @param now - Current controller time.
     * @param delay - Delay before the next reconciliation.
     */
    finish(saved: EngineEnvironmentEntry, owner: string, now: number, delay: number): Promise<void>;
}
