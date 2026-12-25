import { createHash } from "node:crypto";
import type { ResourceAmounts } from "@hitchlet/contracts";
import type { HyperVRuntimeFacts } from "@hitchlet/contracts/internal";
import { passedCapabilityScopes, vmAttestationValidBefore } from "./attestation.js";

/** Identity to verify against the Provider's sealed template inventory. */
interface HyperVTemplateBinding
{
    /** Registered Hyper-V namespace. */
    readonly nativeRuntimeNamespaceId: string;
    /** Expected template export name. */
    readonly artifactRef: string;
    /** Expected template export digest. */
    readonly digest: string;
    /** Expected template architecture. */
    readonly architecture: string;
    /** Expected guest operating system. */
    readonly guestOs: string;
}

/** Current Inventory projections relevant to the qualification decision. */
interface HyperVQualificationTarget
{
    /** Native identity of the active runtime connection. */
    readonly namespaceId: string;
    /** Registered Provider family. */
    readonly backend: string;
    /** Configured host architecture. */
    readonly architecture: string;
    /** Configured host operating system. */
    readonly hostOs: string;
    /** Execution mode from the Node's current configuration. */
    readonly executionMode: unknown;
    /** Whether the execution configuration contains a runtime profile. */
    readonly runtimeProfileConfigured: boolean;
    /** Namespace bound to the verified connection revision. */
    readonly verifiedNamespaceId: unknown;
    /** Hypervisor version bound to the verified connection revision. */
    readonly verifiedHyperVVersion: unknown;
}

/** Report and requested validity for an Inventory qualification. */
interface HyperVQualificationRequest
{
    /** Namespace named by the operator's qualification command. */
    readonly expectedNamespaceId: string;
    /** Hypervisor version named by the command. */
    readonly expectedHyperVVersion: string;
    /** Qualified template export name. */
    readonly templateRef: string;
    /** Qualified template export digest. */
    readonly templateDigest: string;
    /** Qualified guest OS. */
    readonly guestOs: string;
    /** Qualified VM architecture. */
    readonly architecture: string;
    /** Time of the verification report. */
    readonly checkedAt: string;
    /** Requested lifetime in seconds, when provided. */
    readonly validForSeconds?: number | undefined;
    /** Outcomes reported for the qualification scopes. */
    readonly report: Readonly<{
        /** Scope outcomes keyed by capability. */
        readonly scopes: unknown;
    }>;
}

/** Qualified evidence needed to write the attestation. */
interface HyperVQualificationDecision
{
    /** Sealed payloads and the observed read-only transport on this host. */
    readonly toolDiskCache: NonNullable<HyperVRuntimeFacts["toolDiskCache"]>;
    /** Verification report time in Unix milliseconds. */
    readonly checkedAtMs: number;
    /** Exclusive report deadline to recheck under the write lock. */
    readonly reportValidBeforeMs: number;
    /** Verified lifetime in seconds. */
    readonly validForSeconds: number;
    /** Authenticated native hardware envelope. */
    readonly hardware: Readonly<{
        /** Logical CPU count. */
        readonly cpuCount: number;
        /** Physical memory in bytes. */
        readonly memoryBytes: number;
    }>;
}

/** Durable capabilities published for the qualified Node. */
interface HyperVAttestedCapability extends Readonly<Record<string, unknown>>
{
    /** Stable fingerprint of the verified connection, template, network and report. */
    readonly capabilityFingerprint: string;
}

/** Validates Hyper-V qualification reports against Inventory and Provider evidence. */
export class InventoryHyperVQualification
{
    /**
     * Sets the native proof matcher supplied by the Hyper-V Provider.
     * @param templateMatches - Checks authenticated native template inventory.
     */
    public constructor(private readonly templateMatches: (facts: HyperVRuntimeFacts, expected: HyperVTemplateBinding) => boolean)
    {}

    /**
     * Checks one qualification against the Node's current runtime revision.
     * @param request - Operator request and qualification report.
     * @param target - Verified Node and connection facts.
     * @param facts - Current native facts from the Provider.
     * @param now - Controller time in Unix milliseconds.
     * @returns The report validity and authenticated hardware envelope.
     * @throws RangeError when the runtime, proof, report or requested validity does not qualify.
     */
    public qualify(request: HyperVQualificationRequest, target: HyperVQualificationTarget, facts: HyperVRuntimeFacts, now: number): HyperVQualificationDecision
    {
        if (!facts.available || !facts.hostCpuCount || !facts.hostMemoryBytes || !facts.hyperVVersion)
        {
            throw new RangeError("Hyper-V host facts unavailable");
        }
        const checkedAtMs: number = Date.parse(request.checkedAt);
        const reportValidBeforeMs: number | undefined = vmAttestationValidBefore(checkedAtMs, now);
        const validForSeconds: number = request.validForSeconds ?? 3600;
        if (target.namespaceId !== request.expectedNamespaceId || target.backend !== "hyperv" || target.architecture !== "amd64"
            || target.hostOs !== "windows" || target.executionMode !== "hyperv" || !target.runtimeProfileConfigured
            || target.verifiedNamespaceId !== request.expectedNamespaceId || target.verifiedHyperVVersion !== request.expectedHyperVVersion
            || facts.hyperVVersion !== request.expectedHyperVVersion || reportValidBeforeMs === undefined
            || !Number.isSafeInteger(validForSeconds) || validForSeconds < 3600 || validForSeconds > 30 * 24 * 3600
            || !passedCapabilityScopes(request.report.scopes, ["resourceLimits", "sshBootstrap", "cleanupRecovery"])
            || !this.templateMatches(facts, {
                nativeRuntimeNamespaceId: request.expectedNamespaceId,
                artifactRef: request.templateRef,
                digest: request.templateDigest,
                architecture: request.architecture,
                guestOs: request.guestOs,
            }))
        {
            throw new RangeError("Hyper-V attestation must match the current namespace, sealed template and the required qualification scopes");
        }
        return {
            toolDiskCache: facts.toolDiskCache ?? { digests: [], readOnlyShare: false },
            checkedAtMs, reportValidBeforeMs, validForSeconds,
            hardware: { cpuCount: facts.hostCpuCount, memoryBytes: facts.hostMemoryBytes },
        };
    }

    /**
     * Publishes the Inventory capabilities represented by an accepted attestation.
     * @param request - Original operator request and report.
     * @param decision - Qualification already checked against current runtime facts.
     * @param connectionRevisionId - Verified revision bound to the Node.
     * @param networkProfileRevisionIds - Approved network revisions on this Node.
     * @param capacity - Configured resource envelope checked against native hardware.
     * @returns Capability facts with their stable attestation fingerprint.
     */
    public attestedCapability(
        request: HyperVQualificationRequest,
        decision: HyperVQualificationDecision,
        connectionRevisionId: string,
        networkProfileRevisionIds: readonly string[],
        capacity: ResourceAmounts,
    ): HyperVAttestedCapability
    {
        const networkMode: "trusted_nat" = "trusted_nat";
        const capabilityFingerprint: string = createHash("sha256").update(JSON.stringify({
            backendKind: "hyperv", namespaceId: request.expectedNamespaceId, connectionRevisionId,
            hyperVVersion: request.expectedHyperVVersion, templateRef: request.templateRef,
            templateDigest: request.templateDigest, guestOs: request.guestOs, checkedAt: request.checkedAt,
            networkMode, networkProfileRevisionIds, report: request.report,
        })).digest("hex");
        return {
            toolDiskCache: decision.toolDiskCache,
            cpuHardLimit: "verified", memoryHardLimit: "verified", scratchHardLimit: "unsupported",
            networkMode, networkPolicyEnforcement: "unsupported", storagePolicyEnforcement: "unsupported",
            supportedAccess: ["ssh"], resourceKinds: ["vm"], architectures: ["amd64"], guestOs: [request.guestOs], capacity,
            verifiedNetworkProfileRevisionIds: [...networkProfileRevisionIds], verifiedStorageProfileRevisionIds: [],
            providerVersion: `Hyper-V/${request.expectedHyperVVersion}`,
            expiresAt: new Date(decision.checkedAtMs + decision.validForSeconds * 1000).toISOString(),
            observedAt: new Date(decision.checkedAtMs).toISOString(), evidenceValidForSeconds: decision.validForSeconds,
            capabilityFingerprint, connectionRevisionId,
            nativeNamespaceId: request.expectedNamespaceId, hyperVVersion: request.expectedHyperVVersion,
            templateRef: request.templateRef, templateDigest: request.templateDigest, architecture: "amd64",
            offline: false, manualReport: request.report,
        };
    }
}
