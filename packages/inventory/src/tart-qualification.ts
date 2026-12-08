import { createHash } from "node:crypto";
import type { ResourceAmounts } from "@hitchlet/contracts";
import { tartQualificationScopeNames } from "@hitchlet/contracts/admin";
import type { NodeCapabilityAttestationInput } from "@hitchlet/contracts/admin";
import type { TartRuntimeFacts } from "@hitchlet/contracts/internal";
import { passedCapabilityScopes, validTartAttestedCapability, vmAttestationValidBefore } from "./attestation.js";

/** Discriminant for a Tart qualification. */
interface TartBackendQualification
{
    /** Named Provider family. */
    readonly backendKind: "tart";
}

/** Operator's qualification of a Tart Node and its sealed template. */
export type TartQualificationRequest = Extract<NodeCapabilityAttestationInput, TartBackendQualification>;

/** Frozen template evidence to match through the native Provider. */
interface TartTemplateBinding
{
    /** Runtime namespace authorized to host the template. */
    readonly nativeRuntimeNamespaceId: string;
    /** Original template name. */
    readonly artifactRef: string;
    /** Expected sealed template digest. */
    readonly digest: string;
    /** Expected guest architecture. */
    readonly architecture: string;
    /** Expected guest operating system. */
    readonly guestOs: string;
}

/** Authenticated raw capacity supplied to the shared Capacity predicate. */
interface TartHostCapacity
{
    /** Host logical CPU count. */
    readonly cpuCount: number;
    /** Host physical memory in bytes. */
    readonly memoryBytes: number;
}

/** Registered Tart subject selected for one periodic observation. */
export interface TartObservationTarget
{
    /** Verified runtime connection revision. */
    readonly connectionRevisionId: string;
    /** Registered native namespace. */
    readonly namespaceId: string;
    /** Recorded host platform. */
    readonly hostOs: string;
    /** Recorded host architecture. */
    readonly architecture: string;
    /** Configured CPU and memory budget. */
    readonly capacity: Readonly<Pick<ResourceAmounts, "cpuMillis" | "memoryMiB">>;
}

/** Whether a saved attestation still authorizes observing the original runtime. */
export type TartObservationEligibility =
    | Readonly<{
        /** A still-valid attestation can be compared with live Provider facts. */
        outcome: "eligible";
        /** Original attestation from the durable Node snapshot. */
        capability: Readonly<Record<string, unknown>>;
    }>
    | Readonly<{
        /** Expired or invalid evidence cannot be refreshed. */
        outcome: "expired" | "unhealthy";
    }>;

/** Current Node and placement facts to compare again when committing. */
export interface TartQualificationTarget
{
    /** Stable Machine identity. */
    readonly machineId: string;
    /** Machine revision protecting the state and power transition. */
    readonly machineVersion: number;
    /** Node revision read with its configuration. */
    readonly nodeVersion: number;
    /** Verified runtime connection revision. */
    readonly connectionRevisionId: string;
    /** Registered native Provider namespace. */
    readonly namespaceId: string;
    /** Registered Provider family. */
    readonly backend: string;
    /** Recorded execution mode. */
    readonly executionMode: unknown;
    /** Whether the runtime configuration contains a profile. */
    readonly runtimeProfileConfigured: boolean;
    /** Registered host architecture. */
    readonly architecture: string;
    /** Registered host operating system. */
    readonly hostOs: string;
    /** Native namespace in the stored connection proof. */
    readonly verifiedNamespaceId: unknown;
    /** Tart version in the stored connection proof. */
    readonly verifiedTartVersion: unknown;
    /** Capacity pool identity. */
    readonly poolId: string;
    /** Capacity pool revision. */
    readonly poolVersion: number;
    /** Configured envelope to compare against authenticated host capacity. */
    readonly capacity: ResourceAmounts;
    /** Number of requested network revisions that are known to Inventory. */
    readonly knownNetworkRevisions: number;
}

/** Inventory capability facts accepted for one atomic registration. */
interface TartAttestedCapability extends Readonly<Record<string, unknown>>
{
    /** Stable fingerprint of the native identity, template and qualification report. */
    readonly capabilityFingerprint: string;
}

/** Facts and exclusive deadline of an accepted Tart qualification. */
export interface TartQualificationDecision
{
    /** Report verification time in milliseconds. */
    readonly checkedAtMs: number;
    /** Exclusive report deadline to recheck under the write lock. */
    readonly reportValidBeforeMs: number;
    /** Capability to publish with the Node and Machine update. */
    readonly capability: TartAttestedCapability;
}

/** Inventory owns the Tart qualification predicate and its published capability. */
export class InventoryTartQualification
{
    /**
     * Accepts native template and host-capacity evidence through their owners.
     * @param templateMatches - Provider's exact proof predicate.
     * @param fitsHost - Capacity's authenticated host budget predicate.
     */
    public constructor(
        private readonly templateMatches: (facts: TartRuntimeFacts, expected: TartTemplateBinding) => boolean,
        private readonly fitsHost: (capacity: TartObservationTarget["capacity"], host: TartHostCapacity) => boolean,
    )
    {}

    /**
     * Interprets the verified runtime facts, qualification report and current Inventory.
     * @param request - Original operator request.
     * @param target - Facts and version fences from the adapter.
     * @param facts - Current authenticated facts supplied by the native Provider.
     * @param now - Controller time in milliseconds.
     * @returns Accepted capability and the unchanged write-lock deadline.
     * @throws RangeError when the runtime, report, network or envelope is incompatible.
     */
    public qualify(request: TartQualificationRequest, target: TartQualificationTarget, facts: TartRuntimeFacts, now: number): TartQualificationDecision
    {
        const checkedAtMs: number = Date.parse(request.checkedAt);
        const reportValidBeforeMs: number | undefined = vmAttestationValidBefore(checkedAtMs, now);
        const validForSeconds: number = request.validForSeconds ?? 3600;
        const networkMode: "trusted_nat" | "isolated" = request.networkMode ?? "trusted_nat";
        const networkProfileRevisionIds: readonly string[] = request.networkProfileRevisionIds ?? [];
        const requiredScopes: readonly string[] = tartQualificationScopeNames[networkMode];
        if (target.namespaceId !== request.expectedNamespaceId || target.backend !== "tart" || target.architecture !== "arm64"
            || target.hostOs !== "macos" || target.executionMode !== "tart" || !target.runtimeProfileConfigured
            || target.verifiedNamespaceId !== request.expectedNamespaceId || target.verifiedTartVersion !== request.expectedTartVersion
            || reportValidBeforeMs === undefined
            || !Number.isSafeInteger(validForSeconds) || validForSeconds < 3600 || validForSeconds > 30 * 24 * 3600
            || !passedCapabilityScopes(request.report.scopes, requiredScopes)
            || !this.matchesRuntime(facts, request.expectedTartVersion, {
                nativeRuntimeNamespaceId: request.expectedNamespaceId, artifactRef: request.templateRef,
                digest: request.templateDigest, architecture: request.architecture, guestOs: request.guestOs,
            }))
        {
            throw new RangeError("Tart attestation must match the current namespace, sealed template and the required qualification scopes");
        }
        if (target.knownNetworkRevisions !== networkProfileRevisionIds.length || (networkMode === "isolated" && networkProfileRevisionIds.length === 0))
        {
            throw new RangeError("Tart capability report references an unknown network revision");
        }
        if (!this.fitsRuntimeBudget(target.capacity, facts))
        {
            throw new RangeError("Tart capability capacity exceeds authenticated raw host capacity facts");
        }
        const capabilityFingerprint: string = createHash("sha256").update(JSON.stringify({
            backendKind: "tart", namespaceId: request.expectedNamespaceId, connectionRevisionId: target.connectionRevisionId,
            tartVersion: request.expectedTartVersion, templateRef: request.templateRef, templateDigest: request.templateDigest,
            guestOs: request.guestOs, checkedAt: request.checkedAt, networkMode, networkProfileRevisionIds, report: request.report,
        })).digest("hex");
        return {
            checkedAtMs,
            reportValidBeforeMs,
            capability: {
                cpuHardLimit: "verified", memoryHardLimit: "verified", scratchHardLimit: "unsupported",
                networkMode, networkPolicyEnforcement: networkMode === "trusted_nat" ? "unsupported" : "verified",
                storagePolicyEnforcement: "unsupported", supportedAccess: ["ssh"], resourceKinds: ["vm"],
                architectures: ["arm64"], guestOs: [request.guestOs], capacity: target.capacity,
                verifiedNetworkProfileRevisionIds: [...networkProfileRevisionIds], verifiedStorageProfileRevisionIds: [],
                providerVersion: `Tart/${request.expectedTartVersion}`,
                expiresAt: new Date(checkedAtMs + validForSeconds * 1000).toISOString(),
                observedAt: new Date(checkedAtMs).toISOString(), evidenceValidForSeconds: validForSeconds,
                capabilityFingerprint, admissionMode: "constant_online_manual_inventory",
                connectionRevisionId: target.connectionRevisionId, nativeNamespaceId: request.expectedNamespaceId,
                tartVersion: request.expectedTartVersion, templateRef: request.templateRef,
                templateDigest: request.templateDigest, architecture: "arm64", offline: false, powerEnabled: false, manualReport: request.report,
            },
        };
    }

    /**
     * Interprets the saved validity and completeness before asking the Provider for fresh facts.
     * @param value - Decoded capability stored with the Node.
     * @param now - Time of the attempted observation.
     * @returns Whether to probe, mark unknown after expiry, or mark unhealthy for invalid evidence.
     */
    public observeEligibility(value: unknown, now: number): TartObservationEligibility
    {
        if (validTartAttestedCapability(value, now))
        {
            return { outcome: "eligible", capability: value };
        }
        const expiresAt: unknown = isRecord(value) ? value.expiresAt : undefined;
        const expiry: number = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
        return { outcome: Number.isFinite(expiry) && expiry > now ? "unhealthy" : "expired" };
    }

    /**
     * Verifies that the current Tart host still satisfies the saved Node attestation.
     * @param target - Registered namespace, connection and budget from the serving snapshot.
     * @param capability - Attestation accepted by observeEligibility for that snapshot.
     * @param facts - Fresh authenticated Provider facts.
     * @returns Whether Inventory can record a healthy observation for that snapshot.
     */
    public acceptsObservation(target: TartObservationTarget, capability: Readonly<Record<string, unknown>>, facts: TartRuntimeFacts): boolean
    {
        const guestOs: unknown = Array.isArray(capability.guestOs) ? capability.guestOs[0] : undefined;
        const attestedBudget: unknown = capability.capacity;
        return (
            target.hostOs === "macos" &&
            target.architecture === "arm64" &&
            capability.nativeNamespaceId === target.namespaceId &&
            capability.connectionRevisionId === target.connectionRevisionId &&
            isRecord(attestedBudget) &&
            attestedBudget.cpuMillis === target.capacity.cpuMillis &&
            attestedBudget.memoryMiB === target.capacity.memoryMiB &&
            (guestOs === "linux" || guestOs === "macos") &&
            this.matchesRuntime(facts, capability.tartVersion, {
                nativeRuntimeNamespaceId: target.namespaceId, artifactRef: String(capability.templateRef),
                digest: String(capability.templateDigest), architecture: String(capability.architecture), guestOs,
            }) &&
            this.fitsRuntimeBudget(target.capacity, facts)
        );
    }

    /**
     * Combines the Tart version binding with the Provider's native template proof.
     * @param facts - Authenticated Runtime observation.
     * @param expectedVersion - Tart version bound to the attestation.
     * @param expectedTemplate - Native template identity bound to the attestation.
     * @returns Whether the observation proves the frozen Runtime and template.
     */
    private matchesRuntime(facts: TartRuntimeFacts, expectedVersion: unknown, expectedTemplate: TartTemplateBinding): boolean
    {
        return facts.tartVersion === expectedVersion && this.templateMatches(facts, expectedTemplate);
    }

    /**
     * Checks the configured host budget using the authenticated Provider observation.
     * @param capacity - Registered CPU and memory budget.
     * @param facts - Current authenticated host facts.
     * @returns Whether the budget fits observed hardware.
     */
    private fitsRuntimeBudget(capacity: TartObservationTarget["capacity"], facts: TartRuntimeFacts): boolean
    {
        return this.fitsHost(capacity, { cpuCount: facts.hostCpuCount, memoryBytes: facts.hostMemoryBytes });
    }
}

/**
 * Identifies decoded object facts before reading their named fields.
 * @param value - Decoded capability or capacity facts.
 * @returns Whether the value has object fields.
 */
function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
