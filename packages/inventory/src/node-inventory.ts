import type { DockerFailure } from "@hitchlet/contracts/internal";
import type { EngineStorageRevision, VerifiedEngineStorageUpdate, HyperVNodeRuntimeConfigInput, NodeCapabilityAttestationInput, TartNodeRuntimeConfigInput } from "@hitchlet/contracts/admin";
import type { RuntimeFactsRequest } from "./runtime-facts.js";
import type { NodeRegistrationStore } from "./node-registration.js";
import type { TartQualificationDecision, TartQualificationRequest, TartQualificationTarget } from "./tart-qualification.js";

/** Configuration command for a Docker Node runtime. */
export interface NodeRuntimeConfigCommand
{
    /** Node receiving the runtime configuration. */
    readonly nodeId: string;
    /** Node version observed by the caller. */
    readonly expectedVersion: number;
    /** Runtime agent and routing configuration. */
    readonly config: Readonly<Record<string, unknown>>;
    /** Administrator making the change. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
}

/** Configuration command for a Tart Node runtime. */
export interface TartNodeRuntimeConfigCommand
{
    /** Node receiving the runtime configuration. */
    readonly nodeId: string;
    /** Node version observed by the caller. */
    readonly expectedVersion: number;
    /** Tart runtime agent and network deny configuration. */
    readonly config: TartNodeRuntimeConfigInput;
    /** Administrator making the change. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
}

/** Receipt returned after configuring a Node runtime. */
export interface NodeRuntimeConfigReceipt
{
    /** Configured node identity. */
    readonly nodeId: string;
    /** Runtime configuration was stored. */
    readonly runtimeConfigured: true;
    /** Runtime configuration preserves the existing admission preference. */
    readonly admission: "disabled" | "enabled";
    /** New node compare-and-swap version. */
    readonly version: number;
}

/** Selects the Docker branch of the capability attestation contract. */
interface DockerAttestationSelector
{
    /** Engine identity selected by the Docker attestation branch. */
    readonly expectedEngineId: string;
}

/** Docker capability attestation command with the frozen expected identity. */
export type DockerNodeAttestationCommand = Omit<
    Extract<NodeCapabilityAttestationInput, DockerAttestationSelector>,
    "expectedEngineId" | "expectedDockerVersion"
> & {
    /** Node receiving the attestation. */
    readonly nodeId: string;
    /** Node version observed by the caller. */
    readonly expectedVersion: number;
    /** Authenticated Engine identity. */
    readonly engineId: string;
    /** Authenticated Docker server version. */
    readonly dockerVersion: string;
    /** Administrator making the attestation. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
};

/** Receipt returned after accepting a capability attestation. */
export interface NodeCapabilityAttestationReceipt
{
    /** Enabled node identity. */
    readonly nodeId: string;
    /** Attestation enables admission. */
    readonly admission: "enabled";
    /** Initial observed health is healthy. */
    readonly observedHealth: "healthy";
    /** Canonical SHA-256 fingerprint of the published capability document. */
    readonly capabilityFingerprint: string;
    /** Attestation is durable evidence, not an offline node. */
    readonly offline: false;
    /** New node compare-and-swap version. */
    readonly version: number;
}

/** Current Tart registration facts used before probing fresh runtime facts. */
export interface TartAttestationTarget
{
    /** Controller installation identity. */
    readonly installationId: string;
    /** Runtime identity bound to the Node. */
    readonly runtimeIdentityId: string;
    /** Verified connection revision bound to the Node. */
    readonly connectionRevisionId: string;
    /** Node compare-and-swap version read by the caller. */
    readonly nodeVersion: number;
    /** Stored Node configuration. */
    readonly config: Readonly<Record<string, unknown>>;
}

/** Frozen Tart qualification identity committed with the decision. */
export type TartQualificationCommit = Pick<
    TartQualificationRequest,
    "expectedNamespaceId" | "expectedTartVersion" | "templateDigest"
> & {
    /** Node receiving the qualification. */
    readonly nodeId: string;
    /** Administrator making the qualification. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
};

/** Current node facts used to qualify Tart and its sealed template. */
export interface AdminNodeView
{
    /** Node identity. */
    readonly id: string;
    /** Owning physical machine. */
    readonly machineId: string;
    /** Operator-visible node name. */
    readonly name: string;
    /** Provider family represented by the Node. */
    readonly backendKind: "docker" | "hyperv" | "tart";
    /** Current provider connection identity. */
    readonly providerConnectionId: string;
    /** Runtime identity bound to the Node. */
    readonly runtimeIdentityId: string;
    /** Capacity pool supporting the Node. */
    readonly poolId: string;
    /** Current admission state. */
    readonly admission: "enabled" | "draining" | "disabled";
    /** Freshness-checked observation health. */
    readonly observedHealth: "healthy" | "degraded" | "unknown" | "lost";
    /** Most recent Docker observation failure, when applicable. */
    readonly observationFailure?: Readonly<Record<string, unknown>> | null | undefined;
    /** Published capability summary. */
    readonly capabilities: {
        /** Whether current evidence qualifies the Node. */
        readonly verified: boolean;
        /** Exclusive attestation expiry in ISO form, when applicable. */
        readonly expiresAt: string | null;
        /** Attested architectures. */
        readonly architectures: readonly ("amd64" | "arm64")[];
        /** Attested guest operating systems. */
        readonly guestOs: readonly ("linux" | "windows" | "macos")[];
        /** Attested workload kinds. */
        readonly resourceKinds: readonly ("container" | "vm")[];
        /** Attested access protocols. */
        readonly supportedAccess: readonly ("ssh" | "rdp" | "vnc")[];
    };
    /** Time of the last observation, when known. */
    readonly observedAtMs: number | null;
    /** Node compare-and-swap version. */
    readonly version: number;
}

/** Durable snapshot selected for one Docker observation refresh. */
export interface DockerObservationSnapshot
{
    /** Observed node identity. */
    readonly nodeId: string;
    /** Node version observed for the write fence. */
    readonly nodeVersion: number;
    /** Stored node admission state. */
    readonly admission: string;
    /** Exact stored node configuration used by the write fence. */
    readonly configJson: string;
    /** Exact stored capability document used by the write fence. */
    readonly capabilitiesJson: string;
    /** Previous observation time. */
    readonly observedAtMs: number | null;
    /** Current provider connection identity. */
    readonly connectionId: string;
    /** Connection version observed for the write fence. */
    readonly connectionVersion: number;
    /** Current connection revision identity. */
    readonly currentRevisionId: string;
    /** Verified connection revision identity. */
    readonly revisionId: string;
    /** Endpoint URL used to select the Docker probe. */
    readonly endpointUrl: string;
    /** Provider endpoint identity. */
    readonly environmentId: string;
    /** Credential reference used by the connection, when present. */
    readonly apiKeyRef: string | null;
    /** Runtime identity bound to the verified revision. */
    readonly verifiedRuntimeIdentityId: string;
    /** Node runtime identity. */
    readonly runtimeIdentityId: string;
    /** Native Docker Engine identity. */
    readonly engineId: string;
    /** Machine architecture. */
    readonly architecture: string;
    /** Configured CPU budget in millicores. */
    readonly cpuMillis: number;
    /** Configured memory budget in mebibytes. */
    readonly memoryMiB: number;
    /** Configured scratch budget in mebibytes. */
    readonly scratchMiB: number;
}

/** Durable snapshot selected for one Tart observation refresh. */
export interface TartObservationSnapshot
{
    /** Observed node identity. */
    readonly nodeId: string;
    /** Node version observed for the write fence. */
    readonly nodeVersion: number;
    /** Exact stored node configuration used by the write fence. */
    readonly configJson: string;
    /** Exact stored capability document used by the write fence. */
    readonly capabilitiesJson: string;
    /** Decoded capability document, or undefined when stored bytes are invalid. */
    readonly capability: unknown;
    /** Previous observation time. */
    readonly observedAtMs: number | null;
    /** Current provider connection identity. */
    readonly connectionId: string;
    /** Connection version observed for the write fence. */
    readonly connectionVersion: number;
    /** Current connection revision identity. */
    readonly currentRevisionId: string;
    /** Verified connection revision identity. */
    readonly revisionId: string;
    /** Runtime identity bound to the verified revision. */
    readonly verifiedRuntimeIdentityId: string;
    /** Node runtime identity. */
    readonly runtimeIdentityId: string;
    /** Registered native runtime namespace. */
    readonly nativeNamespaceId: string;
    /** Controller installation identity. */
    readonly installationId: string;
    /** Machine architecture. */
    readonly architecture: string;
    /** Machine host operating system. */
    readonly hostOs: string;
    /** Configured CPU budget in millicores. */
    readonly cpuMillis: number;
    /** Configured memory budget in mebibytes. */
    readonly memoryMiB: number;
}

/** Qualification, configuration and observation actions for Inventory Nodes. */
export interface NodeInventoryStore extends NodeRegistrationStore
{
    /**
     * Resolves the verified connection used to check the Engine's storage.
     * @param nodeId - Registered Node that identifies the Engine.
     * @returns The bound target, when the connection is verified.
     */
    engineStorageTarget(nodeId: string): Promise<(RuntimeFactsRequest & {
        /** Selects the installed provider's native fact reader. */
        backendKind: AdminNodeView["backendKind"];
        /** The native Engine addressed by its installed runtime. */
        nativeEngineId: string;
    }) | undefined>;

    /**
     * Stores the current Engine storage for admission of new Tickets.
     * @param target - Verified runtime identity and connection used for the probe.
     * @param change - Storage location and expected previous revision.
     * @param actor - Administrator making the change.
     * @param requestId - Request identity used in the audit record.
     * @returns The effective revision.
     */
    configureEngineStorage(target: RuntimeFactsRequest, change: VerifiedEngineStorageUpdate,
        actor: string, requestId: string): Promise<EngineStorageRevision>;
    /**
     * Lists all registered Nodes with freshness-checked health and capabilities.
     * @returns Current node views.
     */
    listNodes(): Promise<readonly AdminNodeView[]>;

    /**
     * Stores a Docker runtime configuration on a disabled Node.
     * @param input - Node version, configuration and audit identity.
     * @returns The configuration receipt.
     */
    configureRuntime(input: NodeRuntimeConfigCommand): Promise<NodeRuntimeConfigReceipt>;

    /**
     * Stores a Tart runtime configuration on a disabled Node.
     * @param input - Node version, configuration and audit identity.
     * @returns The configuration receipt.
     */
    configureTartRuntime(input: TartNodeRuntimeConfigCommand): Promise<NodeRuntimeConfigReceipt>;

    /**
     * Attests Docker capabilities against the current Engine evidence.
     * @param input - Engine identity, report, scopes and audit identity.
     * @returns The attestation receipt.
     */
    attestCapabilities(input: DockerNodeAttestationCommand): Promise<NodeCapabilityAttestationReceipt>;

    /**
     * Reads the Tart Node facts needed before probing fresh runtime facts.
     * @param nodeId - Node being qualified.
     * @returns Current target facts, when the Node is ready.
     */
    tartAttestationTarget(nodeId: string): Promise<TartAttestationTarget | undefined>;

    /**
     * Reads current Tart target facts and revision fences for commit.
     * @param nodeId - Node being qualified.
     * @param networkProfileRevisionIds - Requested network revisions.
     * @returns Current qualification target, when the Node is ready.
     */
    readTartQualificationTarget(nodeId: string, networkProfileRevisionIds: readonly string[]): Promise<TartQualificationTarget | undefined>;

    /**
     * Commits a qualified Tart capability under the original fences.
     * @param input - Frozen qualification identity and audit fields.
     * @param target - Current target facts read before qualification.
     * @param decision - Verified capability and report validity.
     * @returns The attestation receipt.
     */
    commitTartQualification(input: TartQualificationCommit, target: TartQualificationTarget, decision: TartQualificationDecision): Promise<NodeCapabilityAttestationReceipt>;

    /**
     * Selects enabled Docker Nodes due for observation.
     * @param now - Current controller time.
     * @param minimumAgeMs - Minimum delay since the previous observation.
     * @param limit - Maximum nodes in this refresh batch.
     * @returns Snapshots that can be observed and fenced.
     */
    dueDockerObservations(now: number, minimumAgeMs?: number | undefined, limit?: number | undefined): Promise<readonly DockerObservationSnapshot[]>;

    /**
     * Records one Docker observation while its snapshot remains current.
     * @param snapshot - Snapshot selected for this observation.
     * @param result - Resulting health state.
     * @param observedAtMs - Observation time for healthy results.
     * @param failure - Diagnostic attached to an unhealthy result.
     * @returns Whether the fenced write applied.
     */
    recordDockerObservation(
        snapshot: DockerObservationSnapshot,
        result: "healthy" | "degraded" | "unknown",
        observedAtMs?: number | undefined,
        failure?: DockerFailure | undefined,
    ): Promise<boolean>;

    /**
     * Selects enabled Tart Nodes due for observation.
     * @param now - Current controller time.
     * @param minimumAgeMs - Minimum delay since the previous observation.
     * @param limit - Maximum nodes in this refresh batch.
     * @returns Snapshots that can be observed and fenced.
     */
    dueTartObservations(now: number, minimumAgeMs?: number | undefined, limit?: number | undefined): Promise<readonly TartObservationSnapshot[]>;

    /**
     * Records one Tart observation while its snapshot remains current.
     * @param snapshot - Snapshot selected for this observation.
     * @param result - Resulting health state.
     * @param observedAtMs - Observation time for healthy results.
     * @returns Whether the fenced write applied.
     */
    recordTartObservation(
        snapshot: TartObservationSnapshot,
        result: "healthy" | "degraded" | "unknown",
        observedAtMs?: number | undefined,
    ): Promise<boolean>;
}
