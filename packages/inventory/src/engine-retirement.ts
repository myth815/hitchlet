import type { EngineRetirement, EngineRetirementAction } from "@hitchlet/contracts/admin";

/** Original durable facts recorded when one engine retirement starts. */
export interface EngineRetirementIntent
{
    /** Enrolled host used for native retirement, when device-bound. */
    readonly enrollmentId: string | null;
    /** Requested retirement action. */
    readonly action?: EngineRetirementAction | undefined;
    /** Native engine or runtime namespace identity. */
    readonly engineId: string;
    /** Provider connection bound to the Node. */
    readonly connectionId: string;
    /** Whether Hitchlet owns the native VM runtime. */
    readonly managedRuntime?: boolean | undefined;
    /** Provider family owning the engine. */
    readonly provider: "docker" | "tart" | "hyperv";
    /** Controller installation identity. */
    readonly installationId: string;
}

/** Claimed retirement receipt and its original intent. */
export interface EngineRetirementTask
{
    /** Durable retirement receipt currently owned by this worker. */
    readonly receipt: EngineRetirement;
    /** Original retirement intent. */
    readonly intent: EngineRetirementIntent;
}

/** Identifier for one due engine retirement operation. */
export interface EngineRetirementDue
{
    /** Operation identity to claim. */
    readonly id: string;
}

/** Persistence actions for draining and retiring one engine. */
export interface EngineRetirementStore
{
    /**
     * Reads the current retirement receipt for one node.
     * @param nodeId - Node being retired.
     * @returns Current retirement receipt, or null before retirement starts.
     */
    read(nodeId: string): Promise<EngineRetirement | null>;

    /**
     * Starts or replays retirement for one node.
     * @param nodeId - Node being retired.
     * @param actor - Administrator requesting retirement.
     * @param now - Current controller time.
     * @param action - Detach or uninstall action.
     * @returns The durable draining receipt.
     */
    start(nodeId: string, actor: string, now: number, action: EngineRetirementAction): Promise<EngineRetirement>;

    /**
     * Selects retirement operations ready for reconciliation.
     * @param now - Current controller time.
     * @returns Due operation identities in reconciliation order.
     */
    due(now: number): Promise<readonly EngineRetirementDue[]>;

    /**
     * Claims one due retirement operation for a worker owner.
     * @param id - Operation identity.
     * @param owner - Claim token for this reconciliation pass.
     * @param now - Current controller time.
     * @returns Claimed intent and receipt, or undefined when another worker owns it.
     */
    claim(id: string, owner: string, now: number): Promise<EngineRetirementTask | undefined>;

    /**
     * Checks whether the owning host has been archived.
     * @param nodeId - Node whose host is checked.
     * @returns Whether the host is archived.
     */
    archivedHost(nodeId: string): Promise<boolean>;

    /**
     * Checks whether an uninstall still targets the original native engine.
     * @param nodeId - Node being retired.
     * @param engineId - Original native engine identity.
     * @param enrollmentId - Original enrollment identity.
     * @returns Whether the current verified binding still matches the uninstall target.
     */
    matchesUninstallTarget(nodeId: string, engineId: string, enrollmentId: string): Promise<boolean>;

    /**
     * Releases the claim with a waiting phase for later reconciliation.
     * @param receipt - Current retirement receipt.
     * @param owner - Claim token being released.
     * @param now - Current controller time.
     * @param phase - Waiting phase to record.
     */
    waiting(
        receipt: EngineRetirement,
        owner: string,
        now: number,
        phase: "waiting_for_device" | "waiting_for_restart" | "waiting_for_dependencies",
    ): Promise<void>;

    /**
     * Commits final retirement disposition under the original claim.
     * @param receipt - Current retirement receipt.
     * @param connectionId - Provider connection bound to the retired Node.
     * @param owner - Claim token used during reconciliation.
     * @param disposition - Final retirement disposition.
     * @param now - Current controller time.
     */
    finish(
        receipt: EngineRetirement,
        connectionId: string,
        owner: string,
        disposition: NonNullable<EngineRetirement["disposition"]>,
        now: number,
    ): Promise<void>;
}

/** Narrow native action retiring one Docker Engine. */
export interface DockerEngineRetirementPort
{
    /**
     * Retires the exact native Docker Engine on an enrolled host.
     * @param enrollmentId - Enrolled host identity.
     * @param engineId - Native engine identity.
     * @param operationId - Durable retirement operation identity.
     * @returns Native retirement result.
     */
    retire(enrollmentId: string, engineId: string, operationId: string): Promise<"removed" | "retained" | "retry">;
}

/** Request for native VM engine retirement or attachment restoration. */
export interface EngineRetirementVmRequest
{
    /** Durable retirement operation identity. */
    readonly operationId: string;
    /** Native VM provider family. */
    readonly provider: "hyperv" | "tart";
    /** Controller installation identity. */
    readonly installationId: string;
    /** Native VM runtime namespace identity. */
    readonly nativeRuntimeNamespaceId: string;
    /** Whether the engine installation itself is removed. */
    readonly removeEngine: boolean;
    /** Explicit uninstall marker supplied for uninstall actions. */
    readonly uninstall?: true | undefined;
}

/** Narrow native action retiring one VM engine runtime. */
export interface VmEngineRetirementPort
{
    /**
     * Retires the exact native VM Engine on an enrolled host.
     * @param enrollmentId - Enrolled host identity.
     * @param request - Frozen retirement request.
     * @returns Native retirement result.
     */
    retire(enrollmentId: string, request: EngineRetirementVmRequest): Promise<"removed" | "retained" | "retry" | "restart_required">;
}
