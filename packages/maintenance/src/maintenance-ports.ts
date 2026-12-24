import {
    DiagnosticsSchema,
    type BackupView,
    type SystemHealth,
} from "@hitchlet/contracts/admin";
import type { MaintenanceOperations } from "./coordinator.js";

/** Complete Controller maintenance diagnostics. */
export type MaintenanceDiagnostics = ReturnType<typeof DiagnosticsSchema.parse>;

/** Storage actions required by the maintenance application service. */
export interface MaintenanceStore extends MaintenanceOperations
{
    /**
     * Reads the complete current Controller maintenance health.
     * @returns Current admission, disk, recovery and runtime disk health facts.
     */
    health(): Promise<SystemHealth>;
    /**
     * Samples available local capacity and updates durable disk admission.
     * @returns Health after the sample.
     */
    sampleDisk(): Promise<SystemHealth>;
    /**
     * Lists verified backups, newest first.
     * @returns Verified backup receipts with full metadata.
     */
    backups(): Promise<readonly BackupView[]>;
    /**
     * Builds complete Controller diagnostics including health and schema version.
     * @returns Current maintenance diagnostics.
     */
    diagnostics(): Promise<MaintenanceDiagnostics>;
    /**
     * Records that local writes failed until a successful disk probe clears the condition.
     */
    noteWriteFailure(): Promise<void>;
    /**
     * Closes new admission while cleanup and accepted lease handling continue.
     * @param reason - Operator or controller reason recorded with the pause.
     * @param actor - Authenticated actor or controller fallback.
     * @param requestId - Audit request identity.
     * @returns Health after the pause.
     */
    pause(reason: string, actor?: string, requestId?: string): Promise<SystemHealth>;
    /**
     * Reopens new admission only while recovered state and disk health permit it.
     * @param reason - Explicit operator reason recorded with the resume.
     * @param actor - Authenticated actor or controller fallback.
     * @param requestId - Audit request identity.
     * @returns Health after the resume attempt.
     */
    resume(reason: string, actor?: string, requestId?: string): Promise<SystemHealth>;
}

/** Reads whether the Controller and one optional Node accept new work. */
export interface MaintenanceAdmissionPort
{
    /**
     * Checks durable maintenance admission and Node enablement.
     * @param nodeId - Optional Node that must also be enabled.
     * @returns Whether new work may be admitted.
     */
    admissionOpen(nodeId?: string): Promise<boolean>;
}

/** Domain rejection raised when a fresh backup is requested under closed admission. */
export class MaintenanceAdmissionError extends Error
{
    /** Stable failure code translated by the serving boundary. */
    public readonly code: "STORAGE_MAINTENANCE" = "STORAGE_MAINTENANCE";

    /**
     * Creates a closed-admission backup rejection.
     * @param message - Safe operator-facing reason.
     */
    public constructor(message: string)
    {
        super(message);
        this.name = "MaintenanceAdmissionError";
    }
}
