import type { ResourceContract } from "@hitchlet/contracts";
import { planCompute, provisionLimitsMatch, type ComputePlan } from "@hitchlet/resources/compute";
import { decodeProvisionNetwork, freezeNetworkGrant, type NetworkGrantInput, type ProvisionNetwork } from "@hitchlet/resources/network";
import {
    decodeProvisionMounts,
    freezeStorageGrant,
    frozenStorageBindings,
    restoreProvisionMounts,
    type FrozenStorageBinding,
    type ResolvedStorageMount,
    type StorageGrantSelection,
} from "@hitchlet/resources/storage";
import { expect, it } from "vitest";

it("imports and uses all three resource subpaths without a backend", checkResourcePlans);
it("requires resolved storage observations when replaying a real allocation", checkMountReplay);

/**

 * Exercises all published resource subpaths with caller-supplied contract data.

 */
function checkResourcePlans(): void
{
    const limits: ResourceContract["limit"] = { cpuMillis: 2000, memoryMiB: 4096, scratchMiB: 1024 };
    const resources: ResourceContract = {
        request: limits,
        limit: limits,
        isolation: "virtual_machine",
        scratchEnforcement: "best_effort",
        accelerators: [],
    };
    const compute: ComputePlan = planCompute({
        resources,
        artifactId: "image",
        artifactRef: "ubuntu-template",
        artifactDigest: "fixture-digest",
        kind: "vm",
        guestOS: "linux",
        architecture: "amd64",
        requirements: {},
    });
    expect(JSON.stringify(compute.artifact)).toBe(
        '{"id":"image","ref":"ubuntu-template","digest":"fixture-digest","guestOS":"linux","architecture":"amd64"}',
    );
    expect(provisionLimitsMatch(compute.resources, {
        limits: { ...limits, scratchMiB: 900 },
        cpuEnforcement: "hard",
        memoryEnforcement: "hard",
        scratchEnforcement: "best_effort",
        acceleratorAssignments: [],
    })).toBe(true);

    const networkSelection: NetworkGrantInput = {
        kind: "vm",
        networkRevisionId: "net-rev",
        policy: { tartMode: "trusted_nat", ipv6: "disabled", allowedEgress: [] },
        denyRevisionId: "deny-rev",
        denyRules: [],
        nextGrantId: networkGrantId,
    };
    const network: ProvisionNetwork = decodeProvisionNetwork(freezeNetworkGrant(networkSelection), "hyperv_nat");
    expect(JSON.stringify(network)).toBe(
        '{"grantId":"net-grant","revisionId":"net-rev","frozenPlatformDenyRevisionId":"deny-rev","platformDenyRevisionId":"deny-rev",' +
        '"mode":"trusted_nat","ipv6":"not_enforced","allowedEgress":[],"allowedIngressSourceCidrs":[],"managementDenyRules":[],' +
        '"enforcement":"hyperv_nat","verificationRequired":false}',
    );

    const grant: StorageGrantSelection = freezeStorageGrant({
        storageProfileId: "storage",
        authorizedSubpath: "work/project",
        mountPath: "/mnt/source",
        mode: "read_only",
    }, {
        revisionId: "storage-rev",
        protocol: "local",
        configuration: { sourceRef: "/data", allowedModes: ["read_only"], allowedSubpaths: ["work"] },
        secretVersionRef: null,
    }, storageGrantId);
    const bindings: FrozenStorageBinding[] = frozenStorageBindings([grant]);
    expect(JSON.stringify(bindings)).toBe(
        '[{"grantId":"mount-grant","grantRevision":1,"storageProfileRevisionId":"storage-rev","protocol":"local",' +
        '"authorizedSubpath":"work/project","mountPath":"/mnt/source","mode":"read_only","approvedSourceRef":"/data","secretVersionRef":null}]',
    );
    const initial: ResolvedStorageMount[] = decodeProvisionMounts(bindings, false);
    expect(initial).toHaveLength(1);
    expect(restoreProvisionMounts(initial, bindings, true)).toBe(initial);

    const mount: ResolvedStorageMount = initial[0]!;
    const observed: ResolvedStorageMount = { ...mount, resolvedSourceRef: "/data/work/project", sourceValidationEvidenceId: "runtime-observation" };
    expect(restoreProvisionMounts(initial, [observed], false)).toEqual([observed]);
}

/**

 * Verifies that real allocations require observations while Simulator snapshots can retain provisional sources.

 */
function checkMountReplay(): void
{
    expect(readRealMountsWithoutObservation).toThrow("Real runtime mount evidence missing");
    expect(restoreProvisionMounts([], [{ approvedSourceRef: "/data" }], true)).toEqual([]);
}

/**
 * Replays a real allocation from a snapshot that never recorded a resolved source.
 * @returns The restored bindings if the invalid snapshot is accepted.
 */
function readRealMountsWithoutObservation(): ResolvedStorageMount[]
{
    return restoreProvisionMounts([], [{ approvedSourceRef: "/data" }], false);
}

/**
 * Provides a stable network grant identity for the package-use fixture.
 * @returns The network grant identity.
 */
function networkGrantId(): string
{
    return "net-grant";
}

/**
 * Provides a stable storage grant identity for the package-use fixture.
 * @returns The storage grant identity.
 */
function storageGrantId(): string
{
    return "mount-grant";
}
