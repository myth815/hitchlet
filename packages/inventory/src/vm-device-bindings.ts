/** Native runtime families reachable through a registered device. */
type VmBackend = "tart" | "hyperv";

/** Verified allocation identity to recheck before adopting an existing runtime. */
export interface VmBindingWitness
{
    readonly allocationId: string;
    readonly operationId: string;
    readonly connectionRevisionId: string;
    readonly nativeId: string;
    readonly generation: number;
    readonly controlVersion: number;
    readonly controllerEpoch: number;
}

/** A device adoption includes the machine being consolidated and all existing workloads. */
export interface VmDeviceAdoption
{
    readonly machineId: string;
    readonly sourceMachineId: string;
    readonly consumerId: string;
    readonly requestId: string;
    readonly witnesses: readonly VmBindingWitness[];
}

/** Original runtime and connection revision to verify over the proposed channel. */
interface VmDeviceCandidate
{
    readonly backend: VmBackend;
    readonly enrollmentId: string;
    readonly installationId: string;
    readonly runtimeIdentityId: string;
    readonly namespaceId: string;
    readonly revisionId: string;
    readonly activeEndpoint: string;
}

/** Connection identity shown in the machine's transport list. */
interface VmConnection
{
    readonly connectionId: string;
    readonly name: string;
    readonly backendKind: VmBackend;
    readonly activeEndpoint: string;
}

/** Discovery and conditional activation for the device-backed VM transport. */
export interface VmDeviceBindings
{
    /** Lists current connections, including adoption eligibility. */
    listVmDeviceConnections(machineId: string): Promise<readonly (VmConnection & {
        enrollmentId: string | null;
        retired: boolean;
        adoptable: boolean;
    })[]>;
    /** Lists retired connections that may be recovered for cleanup. */
    vmRecoveryConnections(machineId: string): Promise<readonly (VmConnection & { enrollmentId: string })[]>;
    /** Lists enrolled devices for a compatible host. */
    listVmAdoptionDevices(machineId: string): Promise<readonly {
        enrollmentId: string;
        name: string;
        machineId: string;
    }[]>;
    /** Finds the original machine's active or retired connection. */
    vmDeviceCandidate(connectionId: string, machineId: string): Promise<(VmDeviceCandidate & { retired: boolean }) | undefined>;
    /** Resolves the proposed replacement device for a transport transfer. */
    vmDeviceAdoptionCandidate(
        connectionId: string,
        machineId: string,
        enrollmentId: string,
    ): Promise<(VmDeviceCandidate & { sourceMachineId: string }) | undefined>;
    /** Resolves a cleanup-only transport without reopening the retired runtime. */
    vmRecoveryCandidate(connectionId: string, machineId: string): Promise<VmDeviceCandidate | undefined>;
    /** Includes incomplete evidence so the controller can reject unsafe adoption. */
    vmBindingWitnesses(connectionId: string, recovery: boolean): Promise<readonly {
        allocationId: string;
        operationId: string | null;
        connectionRevisionId: string | null;
        nativeId: string | null;
        purpose: "tenant" | "validation" | "infrastructure";
        generation: number;
        controlVersion: number;
        controllerEpoch: number;
    }[]>;
    /** Appends a new revision if the original binding and witnesses still match. */
    activateVmDeviceRevision(
        connectionId: string,
        originalRevision: string,
        enrollmentId: string,
        facts: { nativeRuntimeNamespaceId: string },
        adoption?: VmDeviceAdoption,
    ): Promise<string>;
    /** Conditionally appends a cleanup revision and accounts for recovered capacity. */
    activateVmRecoveryRevision(input: Omit<VmDeviceAdoption, "sourceMachineId"> & {
        connectionId: string;
        originalRevision: string;
        enrollmentId: string;
        facts: { nativeRuntimeNamespaceId: string };
    }): Promise<string>;
    /** Resolves the currently verified channel for a frozen revision. */
    vmDeviceRevision(revisionId: string, backend: VmBackend): Promise<{
        enrollmentId: string;
        namespaceId: string;
        cleanupOnly: boolean;
        revisionId: string;
    } | undefined>;
}
