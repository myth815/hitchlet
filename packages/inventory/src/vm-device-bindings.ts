/** Native runtime families reachable through a registered device. */
type VmBackend = "tart" | "hyperv";

/** Verified allocation identity to recheck before adopting an existing runtime. */
export interface VmBindingWitness
{
    /** Original allocation identity. */
    readonly allocationId: string;
    /** Original provisioning operation. */
    readonly operationId: string;
    /** Revision bound to this allocation. */
    readonly connectionRevisionId: string;
    /** Native identity confirmed by the provider. */
    readonly nativeId: string;
    /** Lease and allocation generation. */
    readonly generation: number;
    /** Current allocation control revision. */
    readonly controlVersion: number;
    /** Controller epoch under which the operation was claimed. */
    readonly controllerEpoch: number;
}

/** A device adoption includes the machine being consolidated and all existing workloads. */
export interface VmDeviceAdoption
{
    /** Machine recorded by the Controller. */
    readonly machineId: string;
    /** Enrolled machine proposed for adoption. */
    readonly sourceMachineId: string;
    /** Authorized operator. */
    readonly consumerId: string;
    /** Original management request. */
    readonly requestId: string;
    /** Native identities and versions checked before activation. */
    readonly witnesses: readonly VmBindingWitness[];
}

/** Original runtime and connection revision to verify over the proposed channel. */
interface VmDeviceCandidate
{
    /** Native VM backend. */
    readonly backend: VmBackend;
    /** Device enrollment that owns the runtime. */
    readonly enrollmentId: string;
    /** Owning Controller installation. */
    readonly installationId: string;
    /** Stable provider identity. */
    readonly runtimeIdentityId: string;
    /** Native namespace expected on the channel. */
    readonly namespaceId: string;
    /** Frozen connection revision. */
    readonly revisionId: string;
    /** Current endpoint of this connection. */
    readonly activeEndpoint: string;
}

/** Connection identity shown in the machine's transport list. */
interface VmConnection
{
    /** Provider connection identity. */
    readonly connectionId: string;
    /** Display name. */
    readonly name: string;
    /** Native VM family. */
    readonly backendKind: VmBackend;
    /** Current endpoint of this connection. */
    readonly activeEndpoint: string;
}

/** Native identity compared with the original runtime before activation. */
interface VmNativeFacts
{
    /** Namespace observed through the proposed device channel. */
    readonly nativeRuntimeNamespaceId: string;
}

/** Discovery and conditional activation for the device-backed VM transport. */
export interface VmDeviceBindings
{
    /**
     * Lists current connections, including adoption eligibility.
     * @param machineId - Machine recorded by the Controller.
     * @returns Connection and device eligibility facts.
     */
    listVmDeviceConnections(machineId: string): Promise<readonly (VmConnection & {
        /** Device enrollment that owns the runtime. */
        enrollmentId: string | null;
        /** Whether only cleanup remains allowed. */
        retired: boolean;
        /** Whether an enrolled device may adopt this runtime. */
        adoptable: boolean;
    })[]>;
    /**
     * Lists retired connections that may be recovered for cleanup.
     * @param machineId - Machine recorded by the Controller.
     * @returns Recoverable connections.
     */
    vmRecoveryConnections(machineId: string): Promise<readonly (VmConnection & {
        /** Device enrollment that owns the runtime. */
        enrollmentId: string;
    })[]>;
    /**
     * Lists enrolled devices for a compatible host.
     * @param machineId - Machine recorded by the Controller.
     * @returns Eligible enrolled devices.
     */
    listVmAdoptionDevices(machineId: string): Promise<readonly {
        /** Device enrollment that owns the runtime. */
        enrollmentId: string;
        /** Display name. */
        name: string;
        /** Machine recorded by the Controller. */
        machineId: string;
    }[]>;
    /**
     * Finds the original machine's active or retired connection.
     * @param connectionId - Provider connection identity.
     * @param machineId - Machine recorded by the Controller.
     * @returns Target facts when present.
     */
    vmDeviceCandidate(connectionId: string, machineId: string): Promise<(VmDeviceCandidate & {
        /** Whether only cleanup remains allowed. */
        retired: boolean;
    }) | undefined>;
    /**
     * Resolves the proposed replacement device for a transport transfer.
     * @param connectionId - Provider connection identity.
     * @param machineId - Machine recorded by the Controller.
     * @param enrollmentId - Device enrollment that owns the runtime.
     * @returns Proposed target and original machine when eligible.
     */
    vmDeviceAdoptionCandidate(
        connectionId: string,
        machineId: string,
        enrollmentId: string,
    ): Promise<(VmDeviceCandidate & {
        /** Enrolled machine proposed for adoption. */
        sourceMachineId: string;
    }) | undefined>;
    /**
     * Resolves a cleanup-only transport without reopening the retired runtime.
     * @param connectionId - Provider connection identity.
     * @param machineId - Machine recorded by the Controller.
     * @returns Retired runtime and selected device, if eligible.
     */
    vmRecoveryCandidate(connectionId: string, machineId: string): Promise<VmDeviceCandidate | undefined>;
    /**
     * Includes incomplete evidence so the controller can reject unsafe adoption.
     * @param connectionId - Provider connection identity.
     * @param recovery - Select witnesses for retired-runtime cleanup.
     * @returns Evidence to verify before switching.
     */
    vmBindingWitnesses(connectionId: string, recovery: boolean): Promise<readonly {
        /** Original allocation identity. */
        allocationId: string;
        /** Original provisioning operation. */
        operationId: string | null;
        /** Revision bound to this allocation. */
        connectionRevisionId: string | null;
        /** Native identity confirmed by the provider. */
        nativeId: string | null;
        /** Original allocation purpose. */
        purpose: "tenant" | "validation" | "infrastructure";
        /** Lease and allocation generation. */
        generation: number;
        /** Current allocation control revision. */
        controlVersion: number;
        /** Controller epoch under which the operation was claimed. */
        controllerEpoch: number;
    }[]>;
    /**
     * Appends a new revision if the original binding and witnesses still match.
     * @param connectionId - Provider connection identity.
     * @param originalRevision - Revision to compare before writing.
     * @param enrollmentId - Device enrollment that owns the runtime.
     * @param facts - Facts confirmed through the proposed transport.
     * @param adoption - Verified transfer and witnesses when adopting.
     * @returns New connection revision.
     */
    activateVmDeviceRevision(
        connectionId: string,
        originalRevision: string,
        enrollmentId: string,
        facts: VmNativeFacts,
        adoption?: VmDeviceAdoption,
    ): Promise<string>;
    /**
     * Conditionally appends a cleanup revision and accounts for recovered capacity.
     * @param input - Original recovery target and verified native evidence.
     * @returns New cleanup revision.
     */
    activateVmRecoveryRevision(input: Omit<VmDeviceAdoption, "sourceMachineId"> & {
        /** Provider connection identity. */
        connectionId: string;
        /** Revision to compare before writing. */
        originalRevision: string;
        /** Device enrollment that owns the runtime. */
        enrollmentId: string;
        /** Facts confirmed through the proposed transport. */
        facts: VmNativeFacts;
    }): Promise<string>;
    /**
     * Resolves the currently verified channel for a frozen revision.
     * @param revisionId - Frozen connection revision.
     * @param backend - Native VM backend.
     * @returns Current verified channel, if present.
     */
    vmDeviceRevision(revisionId: string, backend: VmBackend): Promise<{
        /** Device enrollment that owns the runtime. */
        enrollmentId: string;
        /** Native namespace expected on the channel. */
        namespaceId: string;
        /** Whether execution is restricted to recovery. */
        cleanupOnly: boolean;
        /** Frozen connection revision. */
        revisionId: string;
    } | undefined>;
}
