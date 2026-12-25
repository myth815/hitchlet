import type { HyperVNodeRuntimeConfigInput } from "@hitchlet/contracts/admin";
import type { HyperVRuntimeFacts } from "@hitchlet/contracts/internal";
import type { NodeCapabilityAttestationReceipt, NodeRuntimeConfigReceipt } from "./node-inventory.js";

/** Configuration command for a Hyper-V Node runtime. */
export interface HyperVNodeRuntimeConfigCommand
{
    /** Node receiving the runtime configuration. */
    readonly nodeId: string;
    /** Node version observed by the caller. */
    readonly expectedVersion: number;
    /** Hyper-V runtime agent, switch and management deny configuration. */
    readonly config: HyperVNodeRuntimeConfigInput;
    /** Administrator making the change. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
}

/** Current Hyper-V registration facts used before probing fresh runtime facts. */
export interface HyperVAttestationTarget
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

/** One passed capability qualification scope. */
export interface HyperVCapabilityScopeEvidence
{
    /** Scope verification result. */
    readonly status: "passed";
    /** Short description of the verified evidence. */
    readonly summary: string;
    /** Reference to durable verification evidence. */
    readonly evidenceRef: string;
}

/** Hyper-V qualification report frozen into the capability fingerprint. */
export interface HyperVCapabilityReport
{
    /** Verification run identity. */
    readonly runId: string;
    /** SHA-256 digest of the report document. */
    readonly sha256: string;
    /** Required Hyper-V qualification scopes. */
    readonly scopes: {
        /** Resource-limit scope evidence. */
        readonly resourceLimits: HyperVCapabilityScopeEvidence;
        /** SSH bootstrap scope evidence. */
        readonly sshBootstrap: HyperVCapabilityScopeEvidence;
        /** Cleanup and recovery scope evidence. */
        readonly cleanupRecovery: HyperVCapabilityScopeEvidence;
    };
}

/** Hyper-V capability attestation command with current authenticated facts. */
export interface HyperVCapabilityAttestationCommand
{
    /** Node receiving the attestation. */
    readonly nodeId: string;
    /** Node version observed by the caller. */
    readonly expectedVersion: number;
    /** Verified connection revision expected by the caller. */
    readonly expectedConnectionRevisionId: string;
    /** Expected native Hyper-V namespace. */
    readonly expectedNamespaceId: string;
    /** Expected Hyper-V version. */
    readonly expectedHyperVVersion: string;
    /** Expected sealed template export name. */
    readonly templateRef: string;
    /** Expected sealed template export digest. */
    readonly templateDigest: string;
    /** Expected guest operating system. */
    readonly guestOs: "linux" | "windows";
    /** Expected guest architecture. */
    readonly architecture: "amd64";
    /** Time of the verification report. */
    readonly checkedAt: string;
    /** Requested attestation lifetime in seconds. */
    readonly validForSeconds?: number | undefined;
    /** Frozen verification report. */
    readonly report: HyperVCapabilityReport;
    /** Approved network profile revisions. */
    readonly networkProfileRevisionIds: readonly string[];
    /** Administrator making the attestation. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
    /** Current authenticated Hyper-V runtime facts. */
    readonly facts: HyperVRuntimeFacts;
}

/** Durable snapshot selected for one Hyper-V observation refresh. */
export interface HyperVObservationSnapshot
{
    /** Observed node identity. */
    readonly nodeId: string;
    /** Node version observed for the write fence. */
    readonly nodeVersion: number;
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
    /** Runtime identity bound to the verified revision. */
    readonly verifiedRuntimeIdentityId: string;
    /** Node runtime identity. */
    readonly runtimeIdentityId: string;
    /** Registered native Hyper-V namespace. */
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

/** Configuration, attestation and observation actions for Hyper-V Nodes. */
export interface HyperVAdministrationStore
{
    /**
     * Stores a Hyper-V runtime configuration on a disabled Node.
     * @param input - Node version, configuration and audit identity.
     * @returns The configuration receipt.
     */
    configureRuntime(input: HyperVNodeRuntimeConfigCommand): Promise<NodeRuntimeConfigReceipt>;

    /**
     * Reads the current target facts for Hyper-V qualification.
     * @param nodeId - Node being qualified.
     * @returns Current target facts, when the Node is ready.
     */
    attestationTarget(nodeId: string): Promise<HyperVAttestationTarget | undefined>;

    /**
     * Attests Hyper-V capabilities against current authenticated facts.
     * @param input - Frozen request facts and current provider observation.
     * @returns The attestation receipt.
     */
    attestCapabilities(input: HyperVCapabilityAttestationCommand): Promise<NodeCapabilityAttestationReceipt>;

    /**
     * Selects enabled Hyper-V Nodes due for observation.
     * @param now - Current controller time.
     * @param minimumAgeMs - Minimum delay since the previous observation.
     * @param limit - Maximum nodes in this refresh batch.
     * @returns Snapshots that can be observed and fenced.
     */
    dueObservations(now: number, minimumAgeMs?: number | undefined, limit?: number | undefined): Promise<readonly HyperVObservationSnapshot[]>;

    /**
     * Records one Hyper-V observation while its snapshot remains current.
     * @param snapshot - Snapshot selected for this observation.
     * @param result - Resulting health state.
     * @param observedAtMs - Observation time for healthy results.
     * @param toolDiskCache - Sealed payloads and read-only share observed on the authenticated host.
     * @returns Whether the fenced write applied.
     */
    recordObservation(
        snapshot: HyperVObservationSnapshot,
        result: "healthy" | "degraded" | "unknown",
        observedAtMs?: number | undefined,
        toolDiskCache?: HyperVRuntimeFacts["toolDiskCache"],
    ): Promise<boolean>;
}
