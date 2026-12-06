import { describe, expect, it } from "vitest";
import { portainerCapabilityMatches, validAttestedCapability } from "@hitchlet/inventory";

describe("provider attestation", () =>
{
    it("binds Docker evidence to the revision, Engine, provider version and all budget dimensions", () =>
    {
        const connectionRevisionId: string = "revision";
        const engineId: string = "engine";
        const capacity: Record<string, unknown> = { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 3000 };
        const value: Record<string, unknown> = {
            admissionMode: "observed_host",
            offline: false,
            powerEnabled: false,
            connectionRevisionId,
            engineId,
            cpuHardLimit: "verified",
            memoryHardLimit: "verified",
            capabilityFingerprint: "b".repeat(64),
            providerVersion: "Portainer/2.39.0; Docker/29.1.3",
            architecture: "amd64",
            architectures: ["amd64"],
            guestOs: ["linux"],
            networkPolicyEnforcement: "unsupported",
            manualReport: {
                sha256: "c".repeat(64),
                scopes: { resourceLimits: { status: "passed" } },
            },
            capacity,
        };
        const binding: Parameters<typeof portainerCapabilityMatches>[1] = {
            connectionRevisionId,
            engineId,
            architecture: "amd64",
            providerEvidence: { portainerVersion: "2.39.0", dockerVersion: "29.1.3" },
            capacity,
        };

        expect(validAttestedCapability(value)).toBe(true);
        expect(portainerCapabilityMatches(value, binding)).toBe(true);
        expect(
            portainerCapabilityMatches(value, { ...binding, engineId: "new" }),
        ).toBe(false);
        expect(
            portainerCapabilityMatches(value, {
                ...binding,
                capacity: { ...capacity, scratchMiB: 3001 },
            }),
        ).toBe(false);
    });
});
