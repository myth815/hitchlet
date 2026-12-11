import { describe, expect, it } from "vitest";
import { dockerCapabilityMatches, validAttestedCapability } from "@hitchlet/inventory";

describe("provider attestation", () =>
{
    it("binds Docker evidence to the revision, Engine, provider version", () =>
    {
        const connectionRevisionId: string = "revision";
        const engineId: string = "engine";
        const capacity: Record<string, unknown> = { cpuMillis: 1000, memoryMiB: 2048, scratchMiB: 3000 };
        const value: Record<string, unknown> = {
            offline: false,
            connectionRevisionId,
            engineId,
            cpuHardLimit: "verified",
            memoryHardLimit: "verified",
            capabilityFingerprint: "b".repeat(64),
            providerVersion: "Docker/29.1.3",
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
        const binding: Parameters<typeof dockerCapabilityMatches>[1] = {
            connectionRevisionId,
            engineId,
            architecture: "amd64",
            providerEvidence: { dockerVersion: "29.1.3", transport: "ssh" },
        };

        expect(validAttestedCapability(value)).toBe(true);
        expect(dockerCapabilityMatches(value, binding)).toBe(true);
        expect(
            dockerCapabilityMatches(value, { ...binding, engineId: "new" }),
        ).toBe(false);
    });
});
