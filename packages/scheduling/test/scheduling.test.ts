import {
    applyLivePlacement,
    assessCandidate,
    availability,
    canScheduleWake,
    type CandidateDecision,
    type CandidateEvidence,
    type MachineWakeEvidence,
    type PlacementRequirements,
} from "@hitchlet/scheduling";
import { expect, it } from "vitest";

/** Frozen request used across placement comparisons. */
const requirements: PlacementRequirements = {
    kind: "vm",
    guestOs: "linux",
    requiredLabels: { rack: "studio" },
    requiredCapabilities: ["cpuHardLimit"],
    requested: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 200 },
    scratchEnforcement: "required",
    requiresNetworkVerification: true,
    networkRevisionId: "network-v2",
    storageRevisionIds: ["data-v3"],
};

/** Named directory and qualification facts with no connection to an application store. */
const evidence: CandidateEvidence = {
    executionEnabled: true,
    implementationReason: null,
    labels: { rack: "studio" },
    architecture: "arm64",
    guestOs: "linux",
    resourceKinds: ["vm"],
    architectures: ["arm64"],
    guestOperatingSystems: ["linux"],
    qualification: { kind: "expiration", expiresAtMs: 1000 },
    cpuHardLimit: true,
    memoryHardLimit: true,
    scratchHardLimit: true,
    networkPolicyEnforcement: true,
    verifiedCapabilities: ["cpuHardLimit"],
    supportsAccess: true,
    verifiedNetworkRevisionIds: ["network-v2"],
    verifiedStorageRevisionIds: ["data-v3"],
    artifact: {
        minimum: { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 200 },
        gateway: undefined,
        requiredCapabilities: ["cpuHardLimit"],
        supportsAccess: true,
    },
};

it("separates environment compatibility from expiring evidence and ordered host blockers", testPlacement);
it("keeps exact wake timing, off evidence and explicit maintenance intent", testWake);

/**
 * Exercises the public placement decision without a provider or SQLite.
 */
function testPlacement(): void
{
    const eligible: CandidateDecision = assessCandidate(requirements, evidence, 999);
    expect(eligible).toEqual({ matches: true, environmentMatches: true, reasonCodes: [] });

    const expired: CandidateDecision = assessCandidate(requirements, {
        ...evidence,
        executionEnabled: false,
        scratchHardLimit: false,
        verifiedStorageRevisionIds: [],
    }, 1000);
    expect(expired).toEqual({
        matches: false,
        environmentMatches: true,
        reasonCodes: ["execution_mode_disabled", "capabilities_expired", "capabilities_unavailable", "storage_profile_unverified"],
    });

    const blocked: CandidateDecision = applyLivePlacement(expired, {
        connected: false,
        powerAvailable: false,
        admissionOpen: false,
        admissionReasons: ["provider_connection_unavailable", "host_capacity", "host_capacity"],
    });
    expect(blocked).toEqual({
        matches: false,
        environmentMatches: true,
        reasonCodes: [
            ...expired.reasonCodes,
            "provider_connection_unavailable",
            "machine_power_unavailable",
            "admission_closed",
            "host_capacity",
        ],
    });
    expect(availability(blocked.environmentMatches, blocked.reasonCodes.length === 0)).toBe("temporarily_unavailable");

    const insufficient: CandidateDecision = assessCandidate({
        ...requirements,
        requested: { ...requirements.requested, memoryMiB: 4095 },
    }, evidence, 999);
    expect(insufficient).toEqual({ matches: false, environmentMatches: false, reasonCodes: ["image_minimum_resources_unmet"] });
    expect(availability(insufficient.environmentMatches, insufficient.reasonCodes.length === 0)).toBe("unsupported");
}

/**
 * Exercises a pending power-cycle boundary with named shutdown evidence.
 */
function testWake(): void
{
    const wake: MachineWakeEvidence = {
        observation: { observedPower: "unknown", desiredPower: "on", updatedAtMs: 1000 },
        lifecycle: "off_expected",
        attempts: 0,
        policy: { enabled: true, realActions: true, wakeOnDemand: true, forbidsForcedPowerOff: true, maximumWakeAttempts: 2 },
        capabilities: { routeVerified: true, wakeFromSleep: true, coldBoot: true, wakeWhilePossiblyOn: true },
        shutdown: { outOfBandConfirmed: false, accepted: true, wakeNotBeforeMs: 1100, transitionDeadlineMs: 1300 },
    };
    expect(canScheduleWake(wake, 1099)).toBe(false);
    expect(canScheduleWake(wake, 1100)).toBe(true);
    expect(canScheduleWake(wake, 1300)).toBe(false);
    expect(canScheduleWake({ ...wake, shutdown: { ...wake.shutdown, accepted: false } }, 1100)).toBe(false);
    expect(canScheduleWake({ ...wake, observation: { ...wake.observation, desiredPower: "off" } }, 1100)).toBe(false);
    expect(canScheduleWake({
        ...wake,
        lifecycle: "off_confirmed",
        observation: { ...wake.observation, observedPower: "off" },
    }, 1100)).toBe(false);
}
