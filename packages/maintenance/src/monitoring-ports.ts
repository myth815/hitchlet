import type {
    LeaseMonitoring,
    LeaseMonitoringHistory,
    LeaseMonitoringSettings,
    ProfileFrame,
    RuntimeLeaseProfileReceipt,
    RuntimeSystemProfileRequest,
    SystemProfileRelease,
    SystemProfileScope,
    SystemProfileStatus,
} from "@hitchlet/contracts/lease-monitoring";
import type { NodeRuntimeProfile } from "./runtime-profile.js";

/** Live owned workload target addressed by a Lease monitoring profile. */
export interface LeaseMonitoringTarget
{
    /** Allocation that owns the workload. */
    readonly allocationId: string;
    /** Allocation generation bound to the monitoring session. */
    readonly generation: number;
    /** Native container identity sampled for the workload. */
    readonly containerId: string;
    /** Provider connection revision used for the Runtime exchange. */
    readonly connectionRevisionId: string;
    /** Runtime identity that owns the container. */
    readonly runtimeIdentityId: string;
    /** Node running the container. */
    readonly nodeId: string;
}

/** Live workload target selected with its current Lease identity. */
export interface LeaseMonitoringSelection extends LeaseMonitoringTarget
{
    /** Current Lease identity that owns the workload. */
    readonly leaseId: string;
}

/** Persisted Lease monitoring preference and its current live collection facts. */
export interface LeaseMonitoringProfile extends LeaseMonitoringTarget
{
    /** Lease identity whose preference is recorded. */
    readonly leaseId: string;
    /** Ticket that owns the Lease. */
    readonly ticketId: string;
    /** Current collector session identity. */
    readonly sessionId: string;
    /** Session start time in epoch milliseconds. */
    readonly openedAtMs: number;
    /** Whether collection is enabled for the current session. */
    readonly enabled: boolean;
    /** Sampling interval in seconds. */
    readonly intervalSeconds: number;
    /** Sample and event retention in days. */
    readonly retentionDays: number;
    /** Current collector state. */
    readonly state: LeaseMonitoring["state"];
    /** Last committed sample stream identity. */
    readonly cursorStream: string | null;
    /** Last committed sample sequence within the stream. */
    readonly cursorSequence: number | null;
    /** Calibrated Runtime clock offset used for sample timestamps. */
    readonly cursorClockOffset: number | null;
    /** Whether a reopen was deferred until the current collector drains. */
    readonly restartPending: boolean;
    /** Last committed sample time, or null after retention expiry. */
    readonly lastSampleAtMs: number | null;
    /** Last committed native event cutoff in Runtime time. */
    readonly eventsReadThroughMs: number | null;
    /** Whether the recorded target still belongs to a live Lease. */
    readonly live: boolean;
    /** First time collection should stop for a finished Lease, when applicable. */
    readonly stopAtMs: number | null;
}

/** Persistence actions required by Lease monitoring reconciliation. */
export interface LeaseMonitoringStore
{
    /**
     * Reads owner-scoped monitoring preferences and current availability.
     * @param ticketId - Ticket whose Lease is observed.
     * @param owner - Authenticated owner, or undefined for full administrator access.
     * @returns Current monitored preference and public availability facts.
     */
    view(ticketId: string, owner: string | undefined): Promise<LeaseMonitoring>;

    /**
     * Reads committed samples and events inside a requested window.
     * @param ticketId - Ticket whose Lease is observed.
     * @param owner - Authenticated owner, or undefined for full administrator access.
     * @param since - Inclusive window start in epoch milliseconds.
     * @param until - Inclusive window end in epoch milliseconds.
     * @returns Samples and OOM events in committed order.
     */
    history(
        ticketId: string,
        owner: string | undefined,
        since: number,
        until: number,
    ): Promise<LeaseMonitoringHistory>;

    /**
     * Resolves the live owned container workload for optional monitoring.
     * @param ticketId - Ticket whose Lease is observed.
     * @param owner - Authenticated owner, or undefined for full administrator access.
     * @returns Current live target, or undefined when no Docker workload is live.
     */
    profileTarget(
        ticketId: string,
        owner: string | undefined,
    ): Promise<LeaseMonitoringSelection | undefined>;

    /**
     * Persists the owner's monitoring preference for a Lease session.
     * @param ticketId - Ticket whose Lease is observed.
     * @param owner - Authenticated owner.
     * @param leaseId - Current Lease identity.
     * @param target - Live workload target when enabling.
     * @param settings - Validated monitoring settings.
     * @param now - Trusted Controller time in epoch milliseconds.
     * @returns Preferences after the change.
     */
    configure(
        ticketId: string,
        owner: string,
        leaseId: string,
        target: LeaseMonitoringTarget | undefined,
        settings: LeaseMonitoringSettings,
        now: number,
    ): Promise<LeaseMonitoring>;

    /**
     * Lists enabled or draining profiles that are due for reconciliation.
     * @param leaseId - Optional single Lease identity to refresh.
     * @returns Matching profile rows in stable order.
     */
    dueProfiles(leaseId?: string): Promise<readonly LeaseMonitoringProfile[]>;

    /**
     * Commits one native profile receipt under the original session and generation fences.
     * @param row - Profile row that initiated the exchange.
     * @param receipt - Runtime receipt to record.
     * @param now - Trusted Controller receipt time in epoch milliseconds.
     * @param exchangeFailed - Whether a failed exchange must preserve terminal evidence.
     */
    recordResult(
        row: LeaseMonitoringProfile,
        receipt: RuntimeLeaseProfileReceipt,
        now: number,
        exchangeFailed?: boolean,
    ): Promise<void>;

    /**
     * Prunes expired samples and events while retaining replay dispositions.
     * @param now - Trusted Controller time in epoch milliseconds.
     */
    prune(now: number): Promise<void>;
}

/** Persisted enabled system profile schedule awaiting collection. */
export interface SystemProfileSchedule
{
    /** Inventory scope sampled by the native Runtime collector. */
    readonly scope: SystemProfileScope;
    /** Resource identity whose system profile is collected. */
    readonly resourceId: string;
    /** Sampling interval in seconds. */
    readonly intervalSeconds: number;
    /** Pinned immutable profile tool release. */
    readonly release: SystemProfileRelease;
    /** Current persisted configuration revision. */
    readonly revision: number;
}

/** Configuration revision partition used to fence committed samples and failures. */
export type SystemProfileRevision = Pick<
    SystemProfileSchedule,
    "scope" | "resourceId" | "revision"
>;

/** Resolved Docker Runtime target for an Engine or Ubuntu system profile. */
export interface SystemProfileTarget
{
    /** Runtime identity bound to the Node. */
    readonly runtimeIdentityId: string;
    /** Native Docker Engine identity. */
    readonly nativeEngineId: string;
    /** Controller installation identity. */
    readonly installationId: string;
    /** Validated Runtime profile used for the native exchange. */
    readonly runtimeProfile: NodeRuntimeProfile;
}

/**
 * Performs one authenticated native Runtime system-profile exchange.
 * @param profile - Validated Runtime Agent profile for the target Node.
 * @param request - Scoped native system-profile request.
 * @returns Untrusted Runtime response to validate at the domain boundary.
 */
export type SystemProfileNativeTransport = (
    profile: NodeRuntimeProfile,
    request: RuntimeSystemProfileRequest,
) => Promise<unknown>;

/** Persistence actions required by system profile observation and configuration. */
export interface SystemProfileStore
{
    /**
     * Reads the public status for one Inventory resource and scope.
     * @param scope - Engine or Ubuntu host scope.
     * @param resourceId - Node or machine identity.
     * @returns Current availability, settings and failure status.
     */
    status(
        scope: SystemProfileScope,
        resourceId: string,
    ): Promise<SystemProfileStatus>;

    /**
     * Reads committed system profile samples inside a requested window.
     * @param scope - Engine or Ubuntu host scope.
     * @param resourceId - Node or machine identity.
     * @param since - Inclusive window start in epoch milliseconds.
     * @param until - Inclusive window end in epoch milliseconds.
     * @returns Samples with an empty event list.
     */
    history(
        scope: SystemProfileScope,
        resourceId: string,
        since: number,
        until: number,
    ): Promise<LeaseMonitoringHistory>;

    /**
     * Checks whether a host is managed by an enrolled device Agent.
     * @param scope - Requested profile scope.
     * @param resourceId - Machine identity to check.
     * @returns Whether the resource uses device-managed profiles.
     */
    onDevice(scope: SystemProfileScope, resourceId: string): Promise<boolean>;

    /**
     * Resolves the native Docker Runtime for an Engine or Ubuntu host.
     * @param scope - Engine or Ubuntu host scope.
     * @param resourceId - Node or machine identity.
     * @returns Resolved target facts, if available.
     */
    target(
        scope: SystemProfileScope,
        resourceId: string,
    ): Promise<SystemProfileTarget | undefined>;

    /**
     * Enables device-managed host profile collection for an enrolled machine.
     * @param resourceId - Machine identity.
     * @param intervalSeconds - Sampling interval in seconds.
     * @returns Resolves when the device profile preference is persisted.
     */
    saveDevice(resourceId: string, intervalSeconds: number): Promise<unknown>;

    /**
     * Saves a native profile configuration for a Runtime target.
     * @param scope - Engine or Ubuntu host scope.
     * @param resourceId - Node or machine identity.
     * @param release - Pinned profile tool release.
     * @param intervalSeconds - Sampling interval in seconds.
     * @returns Resolves when the native profile configuration is persisted.
     */
    save(
        scope: SystemProfileScope,
        resourceId: string,
        release: SystemProfileRelease,
        intervalSeconds: number,
    ): Promise<unknown>;

    /**
     * Disables native profile collection for one resource.
     * @param scope - Engine or Ubuntu host scope.
     * @param resourceId - Node or machine identity.
     * @returns Resolves when native profile collection is disabled.
     */
    stop(scope: SystemProfileScope, resourceId: string): Promise<unknown>;

    /**
     * Lists enabled native profile schedules in stable order.
     * @returns Enabled schedules with pinned releases.
     */
    enabled(): Promise<readonly SystemProfileSchedule[]>;

    /**
     * Commits a sample only while the persisted configuration revision matches.
     * @param row - Scope, resource and revision that initiated collection.
     * @param frame - Sample frame to store.
     * @param pid - Optional native Engine process identity.
     */
    record(
        row: SystemProfileRevision,
        frame: ProfileFrame,
        pid: number | undefined,
    ): Promise<void>;

    /**
     * Records a collection failure for the matching configuration revision.
     * @param row - Scope, resource and revision that attempted collection.
     * @param reason - Classified failure reason.
     * @returns Resolves when the failure has been persisted.
     */
    fail(
        row: SystemProfileRevision,
        reason: NonNullable<SystemProfileStatus["failure"]>,
    ): Promise<unknown>;

    /**
     * Removes samples older than the system profile history lifetime.
     * @param now - Trusted Controller time in epoch milliseconds.
     * @returns Resolves when expired samples have been removed.
     */
    prune(now: number): Promise<unknown>;
}
