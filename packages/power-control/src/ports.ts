import type {
    AcRecovery,
    DevicePowerAction,
    InstancePowerAction,
    PowerSettings,
    SmartPlug,
    WolInterface,
} from "@hitchlet/contracts/admin";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import type { InstancePowerState } from "@hitchlet/environments";
import type { planAcRecovery, planWakeRoutes, WakePeer } from "@hitchlet/maintenance";

/** Bound outlet facts and protected credential reference. */
export interface PlugRecord extends Omit<SmartPlug, "credential" | "selectable">
{
    /** Reference to current protected credentials. */
    secretRef: string | null;
    /** Reported native fingerprint. */
    fingerprint: string | null;
    /** Current outlet revision. */
    revision: number;
}
/** Original supply binding retained for the duration of a power operation. */
interface PlugBindingIdentity
{
    /** Identity of the selected resource. */
    id: string;
    /** Controller outlet identity. */
    peripheralId: string;
    /** Native outlet identity. */
    deviceId: string;
}
/** Current presence on one affected host. */
interface HostPresence
{
    /** Machine whose session the device reported. */
    id: string;
    /** Host usage mode. */
    mode: string;
    /** Most recent live observation in milliseconds. */
    seen: number | null;
    /** Last reported login presence. */
    presence: string;
}
/** Facts used to decide a host power action. */
export interface PowerMaterial
{
    /** Identity of the selected resource. */
    id: string;
    /** Machine version. */
    version: number;
    /** Machine epoch. */
    epoch: number;
    /** Current admission state. */
    admission: string;
    /** Machine usage mode. */
    usage: string;
    /** Current device enrollment. */
    enrollment: string | null;
    /** Most recent live observation in milliseconds. */
    seen: number | null;
    /** Last observed boot identity. */
    boot: string | null;
    /** Time of the observed boot. */
    bootSeen: number | null;
    /** Whether a power cut awaits a fresh observation. */
    cutPending: number;
    /** Record the start of uninterrupted idleness. */
    idle: number | null;
    /** Reason for stopping the host. */
    reason: "energy" | "manual" | null;
    /** Current host power lifecycle. */
    lifecycle: string;
    /** Outstanding power review. */
    review: string | null;
    /** Firmware power restoration behavior. */
    reportedAcRecovery: AcRecovery | null;
    /** Last verified network interfaces. */
    wolInterfaces: WolInterface[] | null;
    /** Host power policy. */
    settings: PowerSettings;
    /** Current verified supply binding. */
    binding: PlugBindingIdentity | null;
    /** Affected hosts including descendants. */
    hosts: HostPresence[];
    /** Outstanding allocations. */
    allocations: number;
    /** Unfinished operations or claims. */
    work: number;
    /** The only unfinished operation, if no other work or claims exist. */
    soleOperation: string | null;
    /** Active maintenance protection. */
    hold: number;
    /** Outstanding power operation. */
    transition: string | null;
    /** Whether the host has been retired. */
    retired: number;
}
/** Live facts and the original concurrency token. */
export interface EnergySnapshot extends PowerMaterial
{
    /** Supply bound to this host. */
    plug: PlugRecord | null;
    /** Routes from the current observations. */
    wakePlan: ReturnType<typeof planWakeRoutes>;
    /** Current power restoration selection. */
    acPlan: ReturnType<typeof planAcRecovery>;
    /** Opaque snapshot used by the adapter for conditional writes. */
    material: string;
    /** Observation time in milliseconds. */
    now: number;
    /** Whether device presence is current. */
    online: boolean;
    /** Login protection of the affected hosts. */
    protection: "occupied" | "unknown" | null;
    /** Login protection outside the selected host. */
    descendantProtection: "occupied" | "unknown" | null;
}
/** Original operation intent. */
export interface PowerIntent
{
    /** Requested power action. */
    action: DevicePowerAction;
    /** Caller or policy that initiated the action. */
    origin: "manual" | "energy" | "demand" | "vm_engine";
    /** VM engine operation that requested a normal restart. */
    vmEngineOperationId?: string;
    /** Last observed boot identity. */
    boot?: string | null;
    /** Original supply binding identity. */
    bindingId?: string | null;
    /** Ticket requiring the host. */
    ticketId?: string;
    /** Node associated with this action. */
    nodeId?: string;
}
/** Durable host power operation. */
export interface EnergyOperation
{
    /** Identity of the selected resource. */
    id: string;
    /** Machine identity. */
    machineId: string;
    /** Current operation or observed power state. */
    state: string;
    /** Original action and ownership facts. */
    intent: PowerIntent;
    /** Last time for a pending action. */
    deadline: number;
    /** Creation time in milliseconds. */
    created: number;
    /** Whether the native command was acknowledged. */
    accepted: boolean;
    /** Whether original demand persists. */
    wanted: boolean;
    /** Last committed stage. */
    stage: string | null;
    /** Binding held by this operation. */
    plugBindingId: string | null;
    /** Native outlet held by this operation. */
    plugDid: string | null;
}
/** A reading from the current binding. */
interface MeterSample
{
    /** Sample time in milliseconds. */
    atMs: number;
    /** Observed power or unknown. */
    watts: number | null;
}
/** Machine with an energy policy or pending work. */
interface HostTarget
{
    /** Identity of the selected resource. */
    id: string;
}
/** Atomic actions on the host power ledger. */
export interface HostPowerStore
{
    /**
     * Read the current host and associated power facts.
     * @param id - Identity under examination.
     * @param now - Observation time in milliseconds.
     * @returns Current facts and concurrency token.
     */
    read(id: string, now: number): Promise<EnergySnapshot>;
    /**
     * Find live machines able to relay a wake packet.
     * @param targetId - Target machine.
     * @param now - Observation time in milliseconds.
     * @returns Eligible relays.
     */
    wakePeers(targetId: string, now: number): Promise<WakePeer[]>;
    /**
     * List machines to inspect for power work.
     * @returns Machines with pending work or energy policy.
     */
    targets(): Promise<HostTarget[]>;
    /**
     * Update policy against the previous host version.
     * @param s - Original host snapshot.
     * @param settings - Host power policy.
     */
    save(s: EnergySnapshot, settings: PowerSettings): Promise<void>;
    /**
     * Close a reviewed operation on the original binding.
     * @param machineId - Machine identity.
     * @param peripheralId - Controller outlet identity.
     * @param bindingId - Original supply binding identity.
     * @param operationId - Operation identity.
     * @param actor - Authorizing caller.
     * @param now - Observation time in milliseconds.
     */
    abandon(machineId: string, peripheralId: string, bindingId: string, operationId: string, actor: string, now: number): Promise<void>;
    /**
     * Record the start of uninterrupted idleness.
     * @param s - Original host snapshot.
     * @param since - Earliest sample time or idle start.
     */
    idle(s: EnergySnapshot, since: number | null): Promise<void>;
    /**
     * Record an operation before dispatch.
     * @param s - Original host snapshot.
     * @param action - Requested power action.
     * @param origin - Caller or policy that initiated the action.
    * @param vmEngineOperationId - Pending VM engine operation confirmed by the administrator.
     * @returns Durable operation identity.
     */
    begin(s: EnergySnapshot, action: DevicePowerAction, origin: "manual" | "energy", vmEngineOperationId?: string): Promise<string>;
    /**
     * Read a durable power intent.
     * @param id - Identity under examination.
     * @param now - Observation time in milliseconds.
     * @returns Operation if still available.
     */
    operation(id: string, now: number): Promise<EnergyOperation | undefined>;
    /**
     * Claim the power action if the facts still match.
     * @param s - Original host snapshot.
     * @param op - Original operation.
     * @returns Whether the operation was claimed.
     */
    dispatch(s: EnergySnapshot, op: EnergyOperation): Promise<boolean>;
    /**
     * Confirm outstanding demand before waking the host.
     * @param s - Original host snapshot.
     * @param op - Original operation.
     * @returns Whether demand still permits waking.
     */
    recheckWake(s: EnergySnapshot, op: EnergyOperation): Promise<boolean>;
    /**
     * Persist loss of the current power supply.
     * @param op - Original operation.
     * @param now - Observation time in milliseconds.
     */
    recordCut(op: EnergyOperation, now: number): Promise<void>;
    /**
     * Record native command acceptance.
     * @param op - Original operation.
     * @param now - Observation time in milliseconds.
     * @param accepted - Whether the native command was acknowledged.
     */
    receipt(op: EnergyOperation, now: number, accepted: boolean): Promise<void>;
    /**
     * Close the original operation.
     * @param op - Original operation.
     * @param state - Current operation or observed power state.
     * @param now - Observation time in milliseconds.
     * @param observation - Native state confirmed on completion.
     */
    finish(op: EnergyOperation, state: "failed" | "succeeded" | "cancelled", now: number, observation?: "online" | "off" | "expected" | "unknown"): Promise<void>;
    /**
     * Record a sample for the original binding.
     * @param machineId - Machine identity.
     * @param bindingId - Original supply binding identity.
     * @param now - Observation time in milliseconds.
     * @param watts - Observed power or unknown.
     */
    recordMeter(machineId: string, bindingId: string, now: number, watts: number | null): Promise<void>;
    /**
     * Read measurements on the current binding.
     * @param id - Identity under examination.
     * @param since - Earliest sample time or idle start.
     * @returns Measurements since the requested time.
     */
    samples(id: string, since: number): Promise<MeterSample[]>;
    /**
     * Read a registered supply.
     * @param peripheralId - Controller outlet identity.
     * @returns Verified supply record.
     */
    getPlug(peripheralId: string): Promise<PlugRecord>;
    /**
     * Release a binding when no action still holds it.
     * @param machineId - Machine identity.
     */
    releaseRetiredPlug(machineId: string): Promise<void>;
}
/** Exact current allocation and native objects. */
export interface AllocationPowerTarget
{
    /** Allocation and operation identity. */
    identity: VmAllocationIdentity;
    /** Engine identity from the connection. */
    engineId: string;
    /** Expected native objects in the original allocation. */
    nativeIds: string[];
    /** Frozen provision contract. */
    contractHash: string;
    /** Machine identity. */
    machineId: string;
    /** Node associated with this action. */
    nodeId: string;
    /** Verified connection revision. */
    revisionId: string;
    /** Current Controller epoch. */
    controllerEpoch: number;
    /** Native execution provider. */
    provider: string;
    /** Provider configuration resolved by the native adapter. */
    config: string;
    /** Last observed allocation state. */
    observed: string;
    /** Count of affected allocations. */
    affected: number;
    /** Login protection of the affected hosts. */
    protection: "occupied" | "unknown" | null;
    /** Parent allocation, if any. */
    parent: string | null;
}
/** Power operation awaiting native confirmation. */
export interface PendingInstancePower
{
    /** Identity of the selected resource. */
    id: string;
    /** Allocation identity. */
    allocationId: string;
    /** Requested power action. */
    action: InstancePowerAction;
    /** Deadline in milliseconds. */
    deadlineMs: number;
    /** Allocation and operation identity. */
    identity: VmAllocationIdentity;
    /** Expected native objects in the original allocation. */
    nativeIds: string[];
}
/** Durable instance operations and fenced reads. */
export interface InstancePowerStore
{
    /**
     * Resolve the original allocation and its current native identity.
     * @param id - Identity under examination.
     * @returns Current allocation and native binding.
     */
    target(id: string): Promise<AllocationPowerTarget>;
    /**
     * Check the allocation and protection at dispatch.
     * @param target - Current allocation binding.
     * @param action - Requested power action.
     */
    revalidate(target: AllocationPowerTarget, action: InstancePowerAction): Promise<void>;
    /**
     * Record an operation before dispatch.
     * @param target - Current allocation binding.
     * @param action - Requested power action.
     * @returns Durable operation identity.
     */
    begin(target: AllocationPowerTarget, action: InstancePowerAction): Promise<string>;
    /**
     * Close the original operation.
     * @param id - Identity under examination.
     * @param state - Current operation or observed power state.
     */
    finish(id: string, state: InstancePowerState | null): Promise<void>;
    /**
     * Read operations awaiting native confirmation.
     * @returns Original pending operations.
     */
    unresolved(): Promise<PendingInstancePower[]>;
    /**
     * Record an expired unresolved operation.
     * @param id - Identity under examination.
     */
    fail(id: string): Promise<void>;
}
/** Native actions for the verified instance. */
export interface InstancePowerDriver
{
    /**
     * Inspect the verified native instance.
     * @param target - Current allocation binding.
     * @param verify - Recheck the binding before a native action.
     * @returns Confirmed native state.
     */
    observe(target: AllocationPowerTarget, verify: () => Promise<void>): Promise<InstancePowerState>;
    /**
     * Dispatch a single action after revalidating its identity.
     * @param target - Current allocation binding.
     * @param action - Requested power action.
     * @param verify - Recheck the binding before a native action.
     * @returns Observed state following dispatch.
     */
    execute(target: AllocationPowerTarget, action: InstancePowerAction, verify: () => Promise<void>): Promise<InstancePowerState>;
}
