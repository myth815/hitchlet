import { tartQualificationScopeNames } from "@hitchlet/contracts/admin";

/**
  * Checks a reported fact before inspecting its named fields.
  * @param value - Candidate fact from an attestation.
  * @returns Whether it has object fields.
  */
function isRecord(value: unknown): value is Record<string, unknown>
{
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Verification scopes required for a Docker filtered-network capability. */
export const DOCKER_FILTERED_SCOPES: readonly [
    "resourceLimits", "firewallInput", "firewallForward", "ipv6", "sshBootstrap",
    "cleanupRecovery",
] = [
    "resourceLimits",
    "firewallInput",
    "firewallForward",
    "ipv6",
    "sshBootstrap",
    "cleanupRecovery",
] as const;

/**
  * Verifies filtered networking with a proved interactive transport.
  * @param scopes - Verification outcomes indexed by scope.
  * @returns Whether networking and an interactive transport passed.
  */
export function passedDockerFilteredScopes(scopes: unknown): boolean
{
    return passedCapabilityScopes(scopes, DOCKER_FILTERED_SCOPES.filter((scope: string): boolean => scope !== "sshBootstrap")) &&
        (passedCapabilityScopes(scopes, ["sshBootstrap"]) || passedCapabilityScopes(scopes, ["vncBootstrap"]));
}

/**
  * Checks that every requested capability scope passed its validation.
  * @param scopes - Verification outcomes indexed by scope.
  * @param names - Required scope names.
  * @returns Whether every requested scope passed.
  */
export function passedCapabilityScopes(
    scopes: unknown,
    names: readonly string[],
): boolean
{
    return (
        isRecord(scopes) &&
        names.every(
            (name: string): boolean => isRecord(scopes[name]) && scopes[name].status === "passed",
        )
    );
}

/**
 * Determines how long a Hyper-V or Tart report may authorize an attestation write.
 * @param checkedAtMs - Report time provided by the verification workflow.
 * @param now - Controller time at preliminary validation.
 * @returns The exclusive report deadline, when the timestamp is within the accepted window.
 */
export function vmAttestationValidBefore(checkedAtMs: number, now: number): number | undefined
{
    if (!Number.isSafeInteger(checkedAtMs) || checkedAtMs > now + 30_000)
    {
        return undefined;
    }
    const validBeforeMs: number = checkedAtMs + 30 * 60_000 + 1;
    return now < validBeforeMs ? validBeforeMs : undefined;
}

/**
  * Checks base Docker health and any attested network and SSH capabilities.
  * @param value - Reported Docker capability.
  * @returns Whether all advertised capabilities have verification evidence.
  * @remarks Changed facts invalidate a durable Docker qualification.
  */
export function validAttestedCapability(
    value: unknown,
): value is Record<string, unknown>
{
    if (!isRecord(value))
    {
        return false;
    }
    // A durable Docker qualification is invalidated by changed facts, not elapsed time.
    if (
        !["constant_online_manual_inventory", "observed_host"].includes(
            String(value.admissionMode),
        ) ||
        value.offline !== false ||
        value.powerEnabled !== false ||
        typeof value.connectionRevisionId !== "string" ||
        value.cpuHardLimit !== "verified" ||
        value.memoryHardLimit !== "verified" ||
        typeof value.capabilityFingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.capabilityFingerprint) ||
        typeof value.providerVersion !== "string" ||
        !Array.isArray(value.architectures) ||
        !Array.isArray(value.guestOs) ||
        !value.guestOs.includes("linux")
    )
    {
        return false;
    }
    const report: unknown = value.manualReport;
    if (!isRecord(report) || typeof report.sha256 !== "string")
    {
        return false;
    }
    return (
        passedCapabilityScopes(report.scopes, ["resourceLimits"]) &&
        (value.networkPolicyEnforcement !== "verified" ||
            passedDockerFilteredScopes(report.scopes)) &&
        (!Array.isArray(value.supportedAccess) ||
            !value.supportedAccess.includes("ssh") ||
            passedCapabilityScopes(report.scopes, ["sshBootstrap"])) &&
        (!Array.isArray(value.supportedAccess) || !value.supportedAccess.includes("vnc") ||
            passedCapabilityScopes(report.scopes, ["vncBootstrap"]))
    );
}

/**
 * Names the versions covered by a report for an authenticated Docker daemon.
 * @param dockerVersion - Observed version of the Docker server.
 * @returns Stable provider version label for the existing qualification record.
 */
export function dockerCapabilityVersion(dockerVersion: string): string
{
    return `Docker/${dockerVersion}`;
}

/** Expected installation and resource envelope for a Docker capability. */
interface DockerCapabilityBinding
{
    /** Revision of the live provider connection. */
    readonly connectionRevisionId: unknown;
    /** Engine identity that published the inventory. */
    readonly engineId: unknown;
    /** Architecture of the expected Engine. */
    readonly architecture: unknown;
    /** Provider and Docker version evidence. */
    readonly providerEvidence: unknown;
    /** Expected CPU, memory, and scratch budget. */
    readonly capacity: unknown;
}

/**
  * Verifies the attested capability against the exact provider and budget binding.
  * @param value - Reported Docker capability.
  * @param binding - Expected installation and resource facts.
  * @returns Whether the capability is valid for the current Engine and resource envelope.
  */
export function dockerCapabilityMatches(
    value: unknown,
    binding: DockerCapabilityBinding,
): boolean
{
    if (
        !validAttestedCapability(value) ||
        !isRecord(binding.providerEvidence) ||
        !isRecord(binding.capacity) ||
        !isRecord(value.capacity)
    )
    {
        return false;
    }
    const expectedCapacity: Record<string, unknown> = binding.capacity;
    const attestedCapacity: Record<string, unknown> = value.capacity;
    return (
        typeof binding.engineId === "string" &&
        typeof binding.connectionRevisionId === "string" &&
        value.engineId === binding.engineId &&
        value.connectionRevisionId === binding.connectionRevisionId &&
        value.architecture === binding.architecture &&
        Array.isArray(value.architectures) &&
        value.architectures.includes(binding.architecture) &&
        typeof binding.providerEvidence.dockerVersion === "string" &&
        (binding.providerEvidence.transport === "ssh" || binding.providerEvidence.transport === "device") &&
        value.providerVersion === dockerCapabilityVersion(binding.providerEvidence.dockerVersion) &&
        ["cpuMillis", "memoryMiB", "scratchMiB"].every(
            (key: string): boolean =>
                typeof expectedCapacity[key] === "number" &&
                attestedCapacity[key] === expectedCapacity[key],
        )
    );
}

/**
  * Checks Tart resource, guest access, and cleanup evidence.
  * @param value - Reported Tart capability.
  * @param now - Current Unix time in milliseconds.
  * @returns Whether the attestation is still valid for its declared network mode.
  * @remarks Strong isolation additionally requires verified network evidence.
  */
export function validTartAttestedCapability(
    value: unknown,
    now: number,
): value is Record<string, unknown>
{
    if (!isRecord(value))
    {
        return false;
    }
    const expiry: number =
        typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) : NaN;
    const report: unknown = value.manualReport;
    const scopes: unknown = isRecord(report) ? report.scopes : undefined;
    const names: readonly string[] = value.networkMode === "trusted_nat"
        ? tartQualificationScopeNames.trusted_nat
        : tartQualificationScopeNames.isolated;
    return (
        Number.isFinite(expiry) &&
        expiry > now &&
        value.admissionMode === "constant_online_manual_inventory" &&
        value.offline === false &&
        value.powerEnabled === false &&
        value.cpuHardLimit === "verified" &&
        value.memoryHardLimit === "verified" &&
        (value.networkMode === "trusted_nat"
            ? value.networkPolicyEnforcement === "unsupported"
            : value.networkPolicyEnforcement === "verified") &&
        typeof value.capabilityFingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(value.capabilityFingerprint) &&
        typeof value.connectionRevisionId === "string" &&
        typeof value.nativeNamespaceId === "string" &&
        typeof value.tartVersion === "string" &&
        value.providerVersion === `Tart/${value.tartVersion}` &&
        typeof value.templateRef === "string" &&
        typeof value.templateDigest === "string" &&
        /^sha256:[a-f0-9]{64}$/.test(value.templateDigest) &&
        value.architecture === "arm64" &&
        Array.isArray(value.architectures) &&
        value.architectures.length === 1 &&
        value.architectures[0] === "arm64" &&
        Array.isArray(value.guestOs) &&
        value.guestOs.length === 1 &&
        (value.guestOs[0] === "linux" || value.guestOs[0] === "macos") &&
        isRecord(value.capacity) &&
        Number.isSafeInteger(value.capacity.cpuMillis) &&
        Number.isSafeInteger(value.capacity.memoryMiB) &&
        isRecord(report) &&
        typeof report.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(report.sha256) &&
        isRecord(scopes) &&
        (value.networkMode === "trusted_nat" ||
            Object.keys(scopes).length === names.length) &&
        passedCapabilityScopes(scopes, names)
    );
}

/**
  * Checks Hyper-V NAT resource, guest access, and cleanup evidence.
  * @param value - Reported Hyper-V capability.
  * @param now - Current Unix time in milliseconds.
  * @returns Whether the attestation is still valid.
  */
export function validHyperVAttestedCapability(
    value: unknown,
    now: number,
): value is Record<string, unknown>
{
    if (!isRecord(value))
    {
        return false;
    }
    const expiry: number =
        typeof value.expiresAt === "string" ? Date.parse(value.expiresAt) : NaN;
    const report: unknown = value.manualReport;
    const scopes: unknown = isRecord(report) ? report.scopes : undefined;
    const names: readonly string[] = ["resourceLimits", "sshBootstrap", "cleanupRecovery"];
    return (
        Number.isFinite(expiry) &&
        expiry > now &&
        value.admissionMode === "constant_online_manual_inventory" &&
        value.offline === false &&
        value.powerEnabled === false &&
        value.cpuHardLimit === "verified" &&
        value.memoryHardLimit === "verified" &&
        value.networkMode === "trusted_nat" &&
        value.networkPolicyEnforcement === "unsupported" &&
        typeof value.capabilityFingerprint === "string" &&
        /^[a-f0-9]{64}$/.test(value.capabilityFingerprint) &&
        typeof value.connectionRevisionId === "string" &&
        typeof value.nativeNamespaceId === "string" &&
        typeof value.hyperVVersion === "string" &&
        value.providerVersion === `Hyper-V/${value.hyperVVersion}` &&
        typeof value.templateRef === "string" &&
        typeof value.templateDigest === "string" &&
        /^sha256:[a-f0-9]{64}$/.test(value.templateDigest) &&
        value.architecture === "amd64" &&
        Array.isArray(value.architectures) &&
        value.architectures.length === 1 &&
        value.architectures[0] === "amd64" &&
        Array.isArray(value.guestOs) &&
        value.guestOs.length === 1 &&
        (value.guestOs[0] === "linux" || value.guestOs[0] === "windows") &&
        isRecord(value.capacity) &&
        Number.isSafeInteger(value.capacity.cpuMillis) &&
        Number.isSafeInteger(value.capacity.memoryMiB) &&
        isRecord(report) &&
        typeof report.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(report.sha256) &&
        isRecord(scopes) &&
        Object.keys(scopes).length === names.length &&
        passedCapabilityScopes(scopes, names)
    );
}
