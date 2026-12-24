import type {
    HostCleanupTarget,
    HostRetirement,
    HostRetirementMode,
} from "@hitchlet/contracts/admin";
import type { HostEnrollmentRecord } from "./host-enrollment.js";

/** Command starting retirement for one enrolled machine. */
export interface HostRetirementStartInput
{
    /** Machine being retired. */
    readonly machineId: string;
    /** Normal drain or forced retirement. */
    readonly mode: HostRetirementMode;
    /** SSH public keys previously authorized on the host. */
    readonly publicKeys: readonly string[];
    /** Secret references to remove after native cleanup. */
    readonly secretRefs: readonly string[];
    /** Administrator requesting retirement. */
    readonly actor: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
    /** Time when retirement started. */
    readonly now: number;
}

/** Host retirement persistence and credential cleanup actions. */
export interface HostRetirementStore
{
    /**
     * Lists retirement state for all enrolled machines.
     * @returns Host retirement views in machine name order.
     */
    list(): Promise<HostRetirement[]>;

    /**
     * Reads retirement state for one machine.
     * @param machineId - Machine identity.
     * @returns Retirement view, when the machine is enrolled.
     */
    read(machineId: string): Promise<HostRetirement | undefined>;

    /**
     * Lists SSH credential references bound only to one enrollment.
     * @param enrollmentId - Enrollment identity.
     * @returns Unique credential references.
     */
    credentials(enrollmentId: string): Promise<readonly string[]>;

    /**
     * Starts retirement, drains the machine and its nodes, and records audit state.
     * @param input - Machine, mode, keys, references and audit identity.
     */
    start(input: HostRetirementStartInput): Promise<void>;

    /**
     * Lists machines with unfinished retirement or credential cleanup.
     * @returns Machine identities needing reconciliation.
     */
    pending(): Promise<readonly string[]>;

    /**
     * Resumes cleanup operations after a verified native engine is attached again.
     * @param now - Current controller time.
     */
    resumeRecoveredNativeCleanup(now: number): Promise<void>;

    /**
     * Cancels never-sent provisioning operations while draining a normal retirement.
     * @param machineId - Machine being retired.
     * @param now - Current controller time.
     */
    cancelUndelivered(machineId: string, now: number): Promise<void>;

    /**
     * Archives the host and settles forced or already-drained retirement state.
     * @param machineId - Machine being retired.
     * @param now - Current controller time.
     */
    archive(machineId: string, now: number): Promise<void>;

    /**
     * Reads credential references pending removal after archival.
     * @param machineId - Archived machine identity.
     * @returns References awaiting removal, or undefined when none remain.
     */
    retiredCredentials(machineId: string): Promise<readonly string[] | undefined>;

    /**
     * Records that all retirement credentials have been removed.
     * @param machineId - Archived machine identity.
     * @param now - Current controller time.
     */
    credentialsRemoved(machineId: string, now: number): Promise<void>;

    /**
     * Reads the archived host cleanup target for one machine.
     * @param machineId - Archived machine identity.
     * @returns Cleanup target, when the host is archived.
     */
    cleanupTarget(machineId: string): Promise<HostCleanupTarget | undefined>;

    /**
     * Reads archived cleanup targets for one host identity.
     * @param identity - Host identity previously retired.
     * @returns Archived cleanup targets in newest-first order.
     */
    cleanupHistory(identity: string): Promise<readonly HostCleanupTarget[]>;
}

/** Read-only enrollment lookup used by host retirement. */
export interface HostEnrollmentFinder
{
    /**
     * Finds one enrollment record by identity, machine or device identity.
     * @param id - Lookup identity.
     * @param kind - Kind of identity being looked up.
     * @returns Enrollment record, when found.
     */
    find(id: string, kind: "enrollment" | "machine" | "device"): Promise<HostEnrollmentRecord | undefined>;
}
