import {
    applyLivePlacement,
    assessCandidate,
    availability,
    type CandidateDecision,
    type CandidateEvidence,
    type PlacementRequirements,
} from "@hitchlet/scheduling";
import { requiresBeforeWake } from "@hitchlet/scheduling/queue";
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

it("waits for human presence observations after wake while keeping capacity and binding checks", () =>
{
    expect(requiresBeforeWake("human_presence_unknown")).toBe(false);
    expect(requiresBeforeWake("human_presence_limited_capacity")).toBe(false);
    expect(requiresBeforeWake("machine_capacity_exhausted")).toBe(true);
    expect(requiresBeforeWake("device_binding_required")).toBe(true);
});

it("separates environment compatibility from expiring evidence and ordered host blockers", testPlacement);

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
        admissionReasons: ["provider_connection_unavailable", "host_capacity", "host_capacity"],
    });
    expect(blocked).toEqual({
        matches: false,
        environmentMatches: true,
        reasonCodes: [
            ...expired.reasonCodes,
            "provider_connection_unavailable",
            "machine_power_unavailable",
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
