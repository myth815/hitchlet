import type { ResourceContract } from "@hitchlet/contracts";
import { planCompute, provisionLimitsMatch, type ComputePlan } from "@hitchlet/resources/compute";
import { decodeProvisionNetwork, resolveProvisionNetwork, freezeNetworkGrant, freezeHyperVUbuntuNetworkGrant, UnsupportedNetworkDestinationError, validateNetworkProfile, type FrozenNetworkGrant, type NetworkGrantInput, type ProvisionNetwork } from "@hitchlet/resources/network";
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

it("plans compute and freezes network and storage grants", checkResourcePlans);
it("requires the stored mount facts for replay", checkMountReplay);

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
    expect(compute.artifact).toEqual({
        id: "image",
        ref: "ubuntu-template",
        digest: "fixture-digest",
        guestOS: "linux",
        architecture: "amd64",
    });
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
    expect(network).toEqual({
        grantId: "net-grant",
        revisionId: "net-rev",
        frozenPlatformDenyRevisionId: "deny-rev",
        platformDenyRevisionId: "deny-rev",
        mode: "trusted_nat",
        ipv6: "not_enforced",
        allowedEgress: [],
        allowedIngressSourceCidrs: [],
        managementDenyRules: [],
        enforcement: "hyperv_nat",
        verificationRequired: false,
    });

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
    expect(bindings).toEqual([{
        grantId: "mount-grant",
        grantRevision: 1,
        storageProfileRevisionId: "storage-rev",
        protocol: "local",
        authorizedSubpath: "work/project",
        mountPath: "/mnt/source",
        mode: "read_only",
        approvedSourceRef: "/data",
        secretVersionRef: null,
    }]);
    const initial: ResolvedStorageMount[] = decodeProvisionMounts(bindings);
    expect(restoreProvisionMounts(initial)).toEqual(initial);

    const mount: ResolvedStorageMount = initial[0]!;
    const observed: ResolvedStorageMount = { ...mount, resolvedSourceRef: "/data/work/project", sourceValidationEvidenceId: "runtime-observation" };
    expect(restoreProvisionMounts([observed])).toEqual([observed]);
}

/**
 * Rejects a frozen grant or missing binding in place of the resolved contract.
 */
function checkMountReplay(): void
{
    expect(readMissingMounts).toThrow("Bound mount facts missing");
    expect(readUnresolvedMounts).toThrow();
}

/**
 * Reads a missing mount list.
 * @returns Resolved bindings if the invalid snapshot is accepted.
 */
function readMissingMounts(): ResolvedStorageMount[]
{
    return restoreProvisionMounts(undefined);
}

/**
 * Replays a grant that never recorded a resolved source.
 * @returns Resolved bindings if the invalid snapshot is accepted.
 */
function readUnresolvedMounts(): ResolvedStorageMount[]
{
    return restoreProvisionMounts([{ approvedSourceRef: "/data" }]);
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

it("pins a designated exit and refuses incompatible execution and replay", checkExitGrant);

/**
 * Verifies that a profile revision or provider change cannot redirect an existing grant.
 */
function checkExitGrant(): void
{
    const policy: Record<string, unknown> = {
        dockerMode: "filtered", exit: "east", ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [],
    };
    const input: NetworkGrantInput = {
        kind: "container", networkRevisionId: "r1", denyRevisionId: "d1", denyRules: [], nextGrantId: networkGrantId, policy,
    };
    validateNetworkProfile(policy);
    const grant: FrozenNetworkGrant = freezeNetworkGrant(input);
    policy.exit = "west";
    expect(decodeProvisionNetwork(grant).exit).toBe("east");
    expect(freezeNetworkGrant(input).exit).toBe("west");
    expect(() => validateNetworkProfile({ ...policy, dockerMode: "bridge" })).toThrow();
    expect(() => freezeNetworkGrant({ ...input, kind: "vm" })).toThrow(UnsupportedNetworkDestinationError);
    expect(freezeHyperVUbuntuNetworkGrant({ ...input, grantId: "id" })).toBeUndefined();
    expect(() => decodeProvisionNetwork(grant, "hyperv_nat")).toThrow();
    expect(() => decodeProvisionNetwork({ ...grant, enforcement: "docker_bridge", verificationRequired: false })).toThrow();
    expect(() => decodeProvisionNetwork({ ...grant, exit: "" })).toThrow();
    expect(() => decodeProvisionNetwork({ ...grant, allowedIngressSourceCidrs: ["192.0.2.0/24"] })).toThrow();
}

it("resolves native attachment from registered capability, not the frozen NAT label", () =>
{
    const grant: FrozenNetworkGrant = freezeNetworkGrant({
        kind: "vm", networkRevisionId: "network", denyRevisionId: "deny", denyRules: [],
        nextGrantId: networkGrantId,
        policy: { tartMode: "trusted_nat", ipv6: "disabled", allowedEgress: [] },
    });
    const nat: {
    /** Expected native support for the guest project network. */
    readonly guestProject: true;
    /** Expected native support for an isolated project network. */
    readonly isolatedProject: false; } = { guestProject: true, isolatedProject: false } as const;
    const tart: ProvisionNetwork = resolveProvisionNetwork(grant, { ...nat, trustedNat: "tart_nat" });
    const hyperv: ProvisionNetwork = resolveProvisionNetwork(grant, { ...nat, trustedNat: "hyperv_nat" });
    expect(tart).toEqual(decodeProvisionNetwork(grant));
    expect(hyperv).toEqual(decodeProvisionNetwork(grant, "hyperv_nat"));
    expect({ ...hyperv, enforcement: tart.enforcement }).toEqual(tart);
    expect(grant.enforcement).toBe("tart_nat");
    expect(() => resolveProvisionNetwork(grant, nat)).toThrow("cannot fulfill trusted NAT");
    const designated: FrozenNetworkGrant = freezeNetworkGrant({
        kind: "container", networkRevisionId: "network", denyRevisionId: "deny", denyRules: [],
        nextGrantId: networkGrantId,
        policy: { dockerMode: "filtered", ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [], exit: "east" },
    });
    expect(resolveProvisionNetwork(designated, { ...nat, isolatedBridge: ["docker_iptables"] })).toEqual(decodeProvisionNetwork(designated));
    expect(() => resolveProvisionNetwork(designated, { ...nat, trustedNat: "hyperv_nat" })).toThrow("cannot fulfill the frozen network grant");
    expect(() => resolveProvisionNetwork({ ...designated, mode: "isolated_vm" }, { ...nat, isolatedBridge: ["docker_iptables"] })).toThrow();
});
