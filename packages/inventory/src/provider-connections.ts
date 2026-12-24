import type { DirectDockerEvidence } from "@hitchlet/contracts/admin";
import type { HyperVRuntimeFacts, TartRuntimeFacts } from "@hitchlet/contracts/internal";

/** Provider connection projection exposed to administrators. */
export interface ProviderConnectionView
{
    /** Connection identity. */
    readonly id: string;
    /** Provider family implemented by the connection. */
    readonly backendKind: "docker" | "tart" | "hyperv";
    /** Runtime identity bound to the connection. */
    readonly runtimeIdentityId: string;
    /** Current immutable revision identity. */
    readonly currentRevisionId: string | null;
    /** Whether the connection is enabled for use. */
    readonly enabled: boolean;
    /** Connection compare-and-swap version. */
    readonly version: number;
    /** Current immutable revision number. */
    readonly revision: number | null;
    /** Provider endpoint reference. */
    readonly endpointUrl: string | null;
    /** Provider endpoint identity. */
    readonly environmentId: string | null;
    /** Time when the revision was verified. */
    readonly verifiedAtMs: number | null;
    /** Safe verified evidence. */
    readonly evidence: DirectDockerEvidence | TartRuntimeFacts | HyperVRuntimeFacts | null;
}

/** Frozen native runtime target requested for first-time discovery. */
export interface ProviderDiscoveryTarget
{
    /** Runtime identity to register on successful discovery. */
    readonly runtimeIdentityId: string;
    /** Runtime profile containing native agent configuration. */
    readonly runtimeProfile: Readonly<Record<string, unknown>>;
}

/** Outcome of starting or replaying one provider discovery operation. */
export interface ProviderDiscoveryStart
{
    /** Whether the operation already completed and its receipt is available. */
    readonly complete: boolean;
    /** Controller installation identity. */
    readonly installationId: string;
    /** Stable connection identity reserved for this discovery. */
    readonly connectionId: string;
    /** Stable revision identity reserved for this discovery. */
    readonly revisionId: string;
}

/** Durable provider discovery operation facts. */
export interface ProviderDiscoveryOperation
{
    /** Discovery operation identity. */
    readonly operationId: string;
    /** Current operation lifecycle state. */
    readonly state: "planned" | "running" | "unknown" | "succeeded";
    /** Parsed stored discovery intent. */
    readonly intent: unknown;
    /** Parsed stored discovery result. */
    readonly result: unknown;
    /** Creation time in Unix milliseconds. */
    readonly createdAtMs: number;
    /** Last update time in Unix milliseconds. */
    readonly updatedAtMs: number;
}

/** Provider connection listing and discovery persistence actions. */
export interface ProviderConnectionStore
{
    /**
     * Lists usable provider connections and their verified evidence.
     * @returns Safe connection projections.
     */
    listConnections(): Promise<readonly ProviderConnectionView[]>;

    /**
     * Starts or replays one provider discovery operation.
     * @param operationId - Stable discovery operation identity.
     * @param target - Runtime identity and profile to discover.
     * @param backend - Native provider family being discovered.
     * @returns Installation and reserved connection facts.
     */
    beginDiscovery(
        operationId: string,
        target: ProviderDiscoveryTarget,
        backend: "tart" | "hyperv",
    ): Promise<ProviderDiscoveryStart>;

    /**
     * Records verified native runtime facts for the discovery operation.
     * @param operationId - Discovery operation identity.
     * @param target - Frozen discovery target.
     * @param connectionId - Reserved connection identity.
     * @param revisionId - Reserved revision identity.
     * @param facts - Authenticated native runtime facts.
     * @param backend - Native provider family being discovered.
     */
    completeDiscovery(
        operationId: string,
        target: ProviderDiscoveryTarget,
        connectionId: string,
        revisionId: string,
        facts: TartRuntimeFacts | HyperVRuntimeFacts,
        backend: "tart" | "hyperv",
    ): Promise<void>;

    /**
     * Marks a running discovery operation as unknown so it can be retried.
     * @param operationId - Discovery operation identity.
     * @param reasonCode - Stable reason for the unknown result.
     */
    markDiscoveryUnknown(operationId: string, reasonCode: string): Promise<void>;

    /**
     * Reads one provider discovery operation with its parsed intent and result.
     * @param operationId - Discovery operation identity.
     * @returns Discovery operation facts, when found.
     */
    findDiscovery(operationId: string): Promise<ProviderDiscoveryOperation | undefined>;
}
