import type { TartRuntimeFacts } from "@hitchlet/contracts/internal";
import {
    InventoryTartQualification,
    type TartObservationEligibility,
    type TartObservationTarget,
    type TartQualificationDecision,
    type TartQualificationRequest,
    type TartQualificationTarget,
} from "@hitchlet/inventory";
import { expect, it, type Mock, vi } from "vitest";

const now: number = Date.parse("2026-12-08T00:00:00Z");
const namespaceId: string = "d4c8aee3-7b53-4487-970e-b354b7b541a1";
const scope: NonNullable<TartQualificationRequest["report"]["scopes"]["resourceLimits"]> = {
    status: "passed", summary: "test evidence", evidenceRef: "fixture",
};
const request: TartQualificationRequest = {
    backendKind: "tart",
    networkMode: "trusted_nat",
    nodeId: "1835ce5b-9a1d-4b7a-b8e5-645889a9a307",
    requestId: "e338343f-9431-43e9-a392-22592be487b7",
    operatorId: "00f06877-01fe-4bb7-aef6-c3d39fc57094",
    expectedVersion: 1,
    expectedNamespaceId: namespaceId,
    expectedTartVersion: "2.40.0",
    templateRef: "test-image",
    templateDigest: `sha256:${"a".repeat(64)}`,
    guestOs: "linux",
    architecture: "arm64",
    checkedAt: new Date(now).toISOString(),
    report: {
        runId: "tart-refresh",
        sha256: "b".repeat(64),
        scopes: { resourceLimits: scope, sshBootstrap: scope, cleanupRecovery: scope },
    },
};
const target: TartQualificationTarget = {
    machineId: "host",
    machineVersion: 1,
    nodeVersion: 1,
    connectionRevisionId: "runtime-revision",
    namespaceId,
    backend: "tart",
    executionMode: "tart",
    runtimeProfileConfigured: true,
    architecture: "arm64",
    hostOs: "macos",
    verifiedNamespaceId: namespaceId,
    verifiedTartVersion: request.expectedTartVersion,
    poolId: "pool",
    poolVersion: 1,
    capacity: { cpuMillis: 4000, memoryMiB: 4096, scratchMiB: 0 },
    knownNetworkRevisions: 0,
};
const facts: TartRuntimeFacts = {
    nativeRuntimeNamespaceId: namespaceId,
    tartVersion: "2.40.0",
    hostOS: "macos",
    hostArch: "arm64",
    hostCpuCount: 4,
    hostMemoryBytes: 4096 * 1024 ** 2,
    templates: [],
};

/**
 * Exercises a fresh qualification and observation through both injected owners.
 */
function usesSameTemplateAndCapacityOwners(): void
{
    const matchesTemplate: Mock<ConstructorParameters<typeof InventoryTartQualification>[0]> = vi.fn().mockReturnValue(true);
    const fitsCapacity: Mock<ConstructorParameters<typeof InventoryTartQualification>[1]> = vi.fn().mockReturnValue(true);
    const inventory: InventoryTartQualification = new InventoryTartQualification(matchesTemplate, fitsCapacity);
    const qualification: TartQualificationDecision = inventory.qualify(request, target, facts, now);
    const observation: TartObservationEligibility = inventory.observeEligibility(qualification.capability, now + 1);
    expect(observation.outcome).toBe("eligible");
    if (observation.outcome !== "eligible")
    {
        throw new Error("The freshly qualified node must be eligible for observation");
    }
    const registeredNode: TartObservationTarget = {
        connectionRevisionId: target.connectionRevisionId,
        namespaceId,
        hostOs: target.hostOs,
        architecture: target.architecture,
        capacity: { cpuMillis: target.capacity.cpuMillis, memoryMiB: target.capacity.memoryMiB },
    };
    expect(inventory.acceptsObservation(registeredNode, observation.capability, facts)).toBe(true);
    expect(matchesTemplate).toHaveBeenCalledTimes(2);
    expect(matchesTemplate.mock.calls[1]).toEqual(matchesTemplate.mock.calls[0]);
    expect(fitsCapacity).toHaveBeenCalledTimes(2);
    expect(fitsCapacity).toHaveBeenLastCalledWith(registeredNode.capacity, {
        cpuCount: facts.hostCpuCount,
        memoryBytes: facts.hostMemoryBytes,
    });
    expect(inventory.acceptsObservation({ ...registeredNode, connectionRevisionId: "other-revision" }, observation.capability, facts)).toBe(false);
    expect(inventory.acceptsObservation(registeredNode, observation.capability, { ...facts, tartVersion: "2.41.0" })).toBe(false);
    expect(fitsCapacity).toHaveBeenCalledTimes(2);
    fitsCapacity.mockReturnValue(false);
    expect(inventory.acceptsObservation(registeredNode, observation.capability, { ...facts, hostCpuCount: 3 })).toBe(false);
    expect(fitsCapacity).toHaveBeenLastCalledWith(registeredNode.capacity, {
        cpuCount: 3,
        memoryBytes: facts.hostMemoryBytes,
    });
}

/**
 * Checks that expiry is exclusive and that incomplete current proof has a separate outcome.
 */
function distinguishesExpiredAndInvalidProof(): void
{
    const inventory: InventoryTartQualification = new InventoryTartQualification(vi.fn().mockReturnValue(true), vi.fn().mockReturnValue(true));
    const qualification: TartQualificationDecision = inventory.qualify(request, target, facts, now);
    const expiry: number = now + 3600 * 1000;
    expect(inventory.observeEligibility(qualification.capability, expiry - 1).outcome).toBe("eligible");
    expect(inventory.observeEligibility(qualification.capability, expiry).outcome).toBe("expired");
    expect(inventory.observeEligibility(undefined, now).outcome).toBe("expired");
    expect(inventory.observeEligibility({ expiresAt: "invalid" }, now).outcome).toBe("expired");
    expect(inventory.observeEligibility({ expiresAt: new Date(expiry).toISOString() }, now).outcome).toBe("unhealthy");
}

it("uses the same Provider proof and Capacity predicate for Tart qualification and observation", usesSameTemplateAndCapacityOwners);
it("distinguishes expired and incomplete current Tart attestations before probing", distinguishesExpiredAndInvalidProof);
