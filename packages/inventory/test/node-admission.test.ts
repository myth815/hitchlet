import type { HyperVRuntimeFacts } from "@hitchlet/contracts/internal";
import type { ResourceAmounts } from "@hitchlet/contracts";
import { InventoryHyperVQualification, InventoryNodeAdmission } from "@hitchlet/inventory";
import { describe, expect, it, type Mock, vi } from "vitest";

describe("Inventory Node admission", () =>
{
    it("requires a current observation, matching provider binding and usable Host assurance", () =>
    {
        const admission: InventoryNodeAdmission = new InventoryNodeAdmission();
        const facts: Parameters<InventoryNodeAdmission["observedHost"]>[0] = {
            admission: "enabled", observedHealth: "healthy", observationFresh: true,
            backend: "portainer", nodePresent: true,
            connection: { engineId: "engine", revisionId: "revision", architecture: "amd64" },
            capacity: { allowed: true, admissionAssurance: "bounded_partial_host" },
            capability: {
                admissionMode: "constant_online_manual_inventory", offline: false, powerEnabled: false,
                engineId: "engine", connectionRevisionId: "revision", architecture: "amd64", architectures: ["amd64"],
                cpuHardLimit: "verified", memoryHardLimit: "verified", capabilityFingerprint: "f".repeat(64),
                providerVersion: "Portainer/2.40.0; Docker/29.5.2", guestOs: ["linux"],
                manualReport: { sha256: "a".repeat(64), scopes: { resourceLimits: { status: "passed" } } },
            },
        };
        expect(admission.observedHost(facts)).toEqual(facts.connection);
        expect(admission.observedHost({ ...facts, observationFresh: false })).toBeUndefined();
        expect(admission.observedHost({ ...facts, connection: { engineId: "other-engine", revisionId: "revision", architecture: "amd64" } })).toBeUndefined();
        expect(admission.observedHost({ ...facts, capacity: { allowed: true, admissionAssurance: "manual_inventory_trial" } })).toBeUndefined();
    });

    it("recognizes one native proof for the active Hyper-V revision and returns its report deadline", () =>
    {
        const now: number = Date.parse("2026-12-07T00:00:00Z");
        const nativeProof: Mock<ConstructorParameters<typeof InventoryHyperVQualification>[0]> = vi.fn().mockReturnValue(true);
        const service: InventoryHyperVQualification = new InventoryHyperVQualification(nativeProof);
        const request: Parameters<InventoryHyperVQualification["qualify"]>[0] = {
            expectedNamespaceId: "namespace", expectedHyperVVersion: "1", templateRef: "ubuntu",
            templateDigest: "sha256:template", guestOs: "linux", architecture: "amd64", checkedAt: new Date(now).toISOString(),
            report: { scopes: { resourceLimits: { status: "passed" }, sshBootstrap: { status: "passed" }, cleanupRecovery: { status: "passed" } } },
        };
        const target: Parameters<InventoryHyperVQualification["qualify"]>[1] = {
            namespaceId: "namespace", backend: "hyperv", architecture: "amd64", hostOs: "windows", executionMode: "hyperv",
            runtimeProfileConfigured: true, verifiedNamespaceId: "namespace", verifiedHyperVVersion: "1",
        };
        const facts: HyperVRuntimeFacts = {
            available: true, hostArchitecture: "AMD64", hostOS: "windows", hostCpuCount: 8, hostMemoryBytes: 8_000_000_000,
            implementedOperations: [], hyperVVersion: "1", nativeRuntimeNamespaceId: "namespace", templates: [],
        };
        const decision: ReturnType<InventoryHyperVQualification["qualify"]> = service.qualify(request, target, facts, now);
        expect(decision).toEqual({
            checkedAtMs: now, reportValidBeforeMs: now + 30 * 60_000 + 1, validForSeconds: 3600,
            hardware: { cpuCount: 8, memoryBytes: 8_000_000_000 },
        });
        expect(nativeProof).toHaveBeenCalledExactlyOnceWith(facts, {
            nativeRuntimeNamespaceId: "namespace", artifactRef: "ubuntu", digest: "sha256:template", architecture: "amd64", guestOs: "linux",
        });
        const capacity: ResourceAmounts = { cpuMillis: 8000, memoryMiB: 4096, scratchMiB: 0 };
        const first: ReturnType<InventoryHyperVQualification["attestedCapability"]> = service.attestedCapability(request, decision, "first", ["network"], capacity);
        const second: ReturnType<InventoryHyperVQualification["attestedCapability"]> = service.attestedCapability(request, decision, "second", ["network"], capacity);
        expect(first).toMatchObject({ supportedAccess: ["ssh"], capacity, networkMode: "trusted_nat", connectionRevisionId: "first" });
        expect(first.capabilityFingerprint).not.toBe(second.capabilityFingerprint);
        expect(() => service.qualify(request, { ...target, verifiedHyperVVersion: "2" }, facts, now)).toThrow(RangeError);
        expect(() => service.qualify(request, target, facts, now + 30 * 60_000 + 1)).toThrow(RangeError);
        nativeProof.mockReturnValueOnce(false);
        expect(() => service.qualify(request, target, facts, now)).toThrow(RangeError);
    });
});
