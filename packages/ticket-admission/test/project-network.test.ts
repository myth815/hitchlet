import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { ExactAcquireRequest, EnvironmentAcquireRequest, ManagedNetworkSelection } from "@hitchlet/contracts";
import type { AdmissionFactsPort, NetworkAdmission, PlacementDecision, PreparedAdmission } from "@hitchlet/contracts/ticket-admission";
import { TicketCandidateMatcher } from "../src/admission/matching.js";
import { prepareAdmission, selectNetwork, type AdmissionPreparationOptions, type NetworkIntent } from "../src/admission/prepare.js";

const owner: string = randomUUID();
const endpoint: string = randomUUID();
const routed: string = randomUUID();
const networkId: string = randomUUID();
const versionId: string = randomUUID();
const profile: string = randomUUID();
const minimum: ExactAcquireRequest["resources"] = { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 };
const interactive: ExactAcquireRequest = { image: { versionId }, networkProfileId: profile, resources: minimum };
const workload: ExactAcquireRequest = { ...interactive, access: { protocol: "none" } };
const join: ExactAcquireRequest["network"] = { mode: "join", networkId };
const both: string[] = [endpoint, routed];
const policy: Record<string, unknown> = {
    dockerMode: "filtered", ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [],
};

/**
 * Runs the public admission preparation against two authorized hosts, only one with a project endpoint.
 * @param request - Exact workload or a recipe chosen by the environment selector.
 * @param changes - Overrides for the network or image facts.
 * @param preference - User input before the environment recipe supplied access defaults.
 * @returns Normalized ticket contract and frozen placement.
 */
async function prepare(
    request: ExactAcquireRequest,
    changes: {
        /** Existing commitment made by another member. */
        transport?: "endpoint" | "route";
        /** Revision-specific policy overrides. */
        policy?: Record<string, unknown>;
        /** Whether the published workload has a companion container. */
        grouped?: boolean;
        /** Use a non-isolated endpoint. */
        shared?: boolean;
        /** Publish an arm64 single workload alongside the amd64 group. */
        mixed?: boolean;
        /** A second amd64 variant has no companion container. */
        sameArchitecture?: boolean;
        /** Installation only accepts explicit requests. */
        optIn?: boolean;
    } = {},
    preference?: EnvironmentAcquireRequest,
): Promise<PreparedAdmission>
{
    const facts: AdmissionFactsPort = {
        consumer: async () => ({
            active: true, version: 1,
            authorization: { imageIds: "all", nodeIds: both, networkProfileIds: [profile], storageProfileIds: [] },
            quota: { maxResources: minimum, maxQueuedTickets: null, maxLeaseTtlSeconds: 3600, maxLifetimeSeconds: 3600 },
        }),
        imageVersion: async () => ({ imageId: versionId, status: "published", imageStatus: "active", ownerConsumerId: null }),
        imageAlias: async () => undefined,
        networkRevision: async () => ({ revisionId: profile, policy: { ...policy, ...changes.policy } }),
        authorizedDirectory: async () => both.flatMap((nodeId: string) =>
        {
            const architecture: string = nodeId === endpoint ? "amd64" : "arm64";
            const variants: string[] = changes.mixed ? ["amd64", "arm64"] : [architecture];
            if (changes.sameArchitecture)
            {
                variants.push("amd64");
            }
            return variants.map((variant: string, index: number) => ({
                nodeId, machineId: nodeId, siteId: nodeId, provider: "docker", architecture: variant,
                nodeArchitecture: architecture, containerGroup: changes.mixed ? index === 0 : !!changes.grouped,
            }));
        }),
        lifecyclePolicy: async () => profile,
        networkDenyBaseline: async () => ({ revisionId: profile, rules: [] }),
        storageRevision: async () => undefined,
    };
    const options: AdmissionPreparationOptions = {
        now: Date.now, id: randomUUID,
        selectManagedNetwork: async (_owner: string, selection?: ManagedNetworkSelection): Promise<NetworkAdmission | undefined> => !selection && changes.optIn ? undefined : {
            networkId, ownerId: owner, access: { gatewayId: profile, groupId: "team" }, nodeIds: both,
            docker: {
                routeNodeIds: both, endpointNodeIds: [endpoint], isolatedNodeIds: changes.shared ? [] : [endpoint],
                ...(changes.transport && { transport: changes.transport }),
            },
            serviceNodeIds: [endpoint],
            exits: { east: { fingerprint: "east", nodeIds: [endpoint] } },
            ...(selection?.mode === "new" && { create: { name: selection.name, lifetime: selection.lifetime } }),
        },
    };
    const intent: NetworkIntent | undefined = await selectNetwork(options, owner, request.network);
    return prepareAdmission(owner, request, facts, options, undefined, intent, undefined, undefined, preference);
}

/**
 * Reassesses the queued ticket after another member chooses its transport.
 * @param prepared - Request frozen before the other member was reserved.
 * @param transport - Choice visible in the current scheduling pass.
 * @param grouped - Whether the actual artifact includes a companion.
 * @returns The placement decision for the dual-capable node.
 */
async function reassess(prepared: PreparedAdmission, transport?: "route" | "endpoint", grouped: boolean = false): Promise<PlacementDecision>
{
    const matcher: TicketCandidateMatcher = new TicketCandidateMatcher({
        schedulingCandidates: async () => [],
        machineAdmission: async () => ({ reasonCodes: [] }),
    }, {
        executionEnabled: () => true, validAttestedCapability: () => true, environmentContractReason: () => null,
        supportsPlacementArtifactAccess: () => true,
    });
    const digest: string = "sha256:" + "a".repeat(64);
    const requirements: Record<string, unknown> = grouped ? {
        bootstrap: { mechanism: "hitchlet-container-group-entrypoint-v1" },
        containerGroup: {
            gateway: {
                artifactRef: "gateway@" + digest, digest, mountPaths: [], stateMountPath: "/var/lib/gateway",
                resources: { cpuMillis: 100, memoryMiB: 48, scratchMiB: 0 }, networkCapability: "tun",
            },
            links: [{ from: "workload", to: "gateway", protocol: "tcp", ports: [80] }],
        },
    } : {};
    return matcher.decide({
        nodeId: endpoint, machineId: endpoint, nodeVersion: 1, machineVersion: 1, poolId: endpoint,
        poolVersion: 1, runtimeIdentityId: endpoint, connectionRevisionId: profile,
        provider: "docker", executionMode: "docker", executionConfigurationFence: "fixed", labels: {},
        ...(transport && { projectTransport: transport }),
        capabilities: {
            resourceKinds: ["container"], architectures: ["amd64"], guestOs: ["linux"],
            verifiedNetworkProfileRevisionIds: [profile], verifiedStorageProfileRevisionIds: [],
            cpuHardLimit: "verified", memoryHardLimit: "verified", networkPolicyEnforcement: "verified",
        },
        power: { standby: false, wakeForDemand: false },
        artifact: { id: versionId, guestOs: "linux", architecture: "amd64", minimum, requirements, accessRecipe: {} },
    }, prepared.contract, prepared.networkRevisionId, prepared.frozen, Date.now());
}

it("preserves ordinary placements when an optional project would break the workload", async () =>
{
    const requests: ExactAcquireRequest[] = [
        interactive, { ...interactive, access: { protocol: "vnc" } },
        { ...workload, startupTools: [{ toolId: "test", version: "1" }] },
    ];
    for (const request of requests)
    {
        const prepared: PreparedAdmission = await prepare(request);
        expect(prepared.contract.allowedNodeIds).toEqual(both);
        expect(prepared.contract.managedNetwork).toBeUndefined();
        expect(prepared.frozen.projectEndpointNodeIds).toBeUndefined();
        expect(prepared.contract.access.protocol).toBe(request.access?.protocol ?? "ssh");
    }
    const egress: Record<string, unknown> = { allowedEgress: [{ cidr: "192.0.2.1/32", protocol: "tcp", ports: [443] }] };
    expect((await prepare(workload, { policy: egress })).managedNetwork).toBeUndefined();
    expect((await prepare(workload, { policy: egress, shared: true })).managedNetwork?.networkId).toBe(networkId);
    expect((await prepare(workload, { shared: true, grouped: true })).managedNetwork).toBeUndefined();
    expect((await prepare(workload, { grouped: true })).managedNetwork?.networkId).toBe(networkId);
});

it("matches a joined transport and keeps the placement vector private", async () =>
{
    const request: ExactAcquireRequest = { ...workload, network: join };
    const mixed: PreparedAdmission = await prepare(request);
    expect(mixed.contract.allowedNodeIds).toEqual(both);
    expect(mixed.frozen.projectEndpointNodeIds).toEqual([endpoint]);
    expect(mixed.contract.managedNetwork).toEqual({ networkId });
    expect(JSON.stringify(mixed.contract)).not.toContain("projectEndpointNodeIds");
    expect((await prepare(request, { transport: "endpoint" })).contract.allowedNodeIds).toEqual([endpoint]);
    expect((await prepare(request, { transport: "route" })).frozen.projectEndpointNodeIds).toEqual([]);
    expect((await prepare({ ...interactive, network: join })).contract.allowedNodeIds).toEqual([routed]);
    const denied: Record<string, string> = { code: "environment_unsupported" };
    await expect(prepare({ ...interactive, network: join }, { transport: "endpoint" })).rejects.toMatchObject(denied);
    await expect(prepare(request, { transport: "endpoint", policy: { dockerMode: "bridge" } })).rejects.toMatchObject(denied);
    await expect(prepare({ ...request, allowedNodeIds: [routed] }, { transport: "endpoint" })).rejects.toMatchObject(denied);
});

it("delivers explicit services and exits on opt-in networks without publishing ordinary defaults", async () =>
{
    const service: ExactAcquireRequest = { ...interactive, projectServices: [{ protocol: "http", port: 80 }] };
    const exit: Parameters<typeof prepare>[1] = { optIn: true, policy: { exit: "east" } };
    const preference: EnvironmentAcquireRequest = { environment: { mode: "requirements", os: "linux" } };
    expect((await prepare(workload, { optIn: true })).managedNetwork).toBeUndefined();
    for (const prepared of [
        await prepare(service, { optIn: true }),
        await prepare(interactive, exit),
        await prepare({ ...service, access: { protocol: "ssh" } }, { optIn: true }, { ...preference, projectServices: [...service.projectServices!] }),
        await prepare({ ...interactive, access: { protocol: "ssh" } }, exit, { ...preference, networkProfileId: profile }),
    ])
    {
        expect(prepared.managedNetwork?.create?.lifetime).toBe("while_in_use");
        expect(prepared.contract.allowedNodeIds).toEqual([endpoint]);
        expect(prepared.contract.access.protocol).toBe("none");
    }
    const denied: Record<string, string> = { code: "environment_unsupported" };
    await expect(prepare(workload, exit, preference)).rejects.toMatchObject(denied);
    await expect(prepare({ ...service, access: { protocol: "ssh" } })).rejects.toMatchObject(denied);
    await expect(prepare(service, { transport: "route" })).rejects.toMatchObject(denied);
    await expect(prepare(workload, { ...exit, grouped: true })).rejects.toMatchObject(denied);
});

it("does not apply an arm64 single-container recipe to an amd64 companion group", async () =>
{
    const options: Parameters<typeof prepare>[1] = { mixed: true, shared: true };
    const project: ExactAcquireRequest = { ...workload, network: join };
    const ordinary: PreparedAdmission = await prepare(workload, options);
    expect(ordinary.contract.allowedNodeIds).toEqual(both);
    expect(ordinary.managedNetwork).toBeUndefined();
    expect((await prepare(project, options)).contract.allowedNodeIds).toEqual([routed]);
    await expect(prepare({ ...project, allowedNodeIds: [endpoint] }, options)).rejects.toMatchObject({ code: "environment_unsupported" });
    await expect(prepare({ ...project, allowedArchitectures: ["amd64"] }, options)).rejects.toMatchObject({ code: "environment_unsupported" });
    const isolated: PreparedAdmission = await prepare({ ...project, allowedNodeIds: [endpoint] }, { mixed: true });
    expect(isolated.frozen.projectEndpointNodeIds).toEqual([endpoint]);
});

it("only authorizes the compatible variant when the same host has both recipes", async () =>
{
    const options: Parameters<typeof prepare>[1] = { mixed: true, shared: true, sameArchitecture: true };
    const request: ExactAcquireRequest = { ...workload, allowedNodeIds: [endpoint] };
    expect((await prepare(request, options)).managedNetwork).toBeUndefined();
    const explicit: PreparedAdmission = await prepare({ ...request, network: join }, options);
    expect(explicit.frozen.projectSingleContainerNodeIds).toEqual([endpoint]);
    expect(JSON.stringify(explicit.contract)).not.toContain("projectSingleContainerNodeIds");
    expect((await reassess(explicit, "endpoint")).matches).toBe(true);
    expect((await reassess(explicit, undefined, true)).matches).toBe(false);
    expect((await reassess(explicit, "endpoint", true)).matches).toBe(false);
    expect((await reassess(explicit, "route", true)).matches).toBe(true);
});

it("keeps a dual-capable queued placement when an earlier ticket reserves a route", async () =>
{
    const request: ExactAcquireRequest = { ...workload, network: join, allowedNodeIds: [endpoint] };
    const pending: PreparedAdmission = await prepare(request);
    expect((await reassess(pending)).matches).toBe(true);
    expect((await reassess(pending, "endpoint")).matches).toBe(true);
    expect((await reassess(pending, "route")).matches).toBe(true);
    expect(pending.frozen.projectRouteFallbackNodeIds).toEqual([endpoint]);
    const isolated: PreparedAdmission = await prepare(request, { grouped: true });
    expect((await reassess(isolated, "endpoint", true)).matches).toBe(true);
    expect((await reassess(isolated, "route", true)).matches).toBe(true);
    expect(JSON.stringify(pending.contract)).not.toContain("projectRouteFallbackNodeIds");
    const routedOnly: PreparedAdmission = await prepare(request, { transport: "route" });
    expect((await reassess(routedOnly, "route")).matches).toBe(true);
    expect((await reassess(routedOnly, "endpoint")).matches).toBe(false);
});

it("never switches a committed endpoint, service or designated exit to a route", async () =>
{
    const request: ExactAcquireRequest = { ...workload, network: join };
    for (const required of [
        await prepare(request, { transport: "endpoint" }),
        await prepare({ ...request, projectServices: [{ protocol: "http", port: 80 }] }),
        await prepare(request, { policy: { exit: "east" } }),
    ])
    {
        expect(required.frozen.projectRouteFallbackNodeIds).toBeUndefined();
        expect((await reassess(required, "endpoint")).matches).toBe(true);
        expect((await reassess(required, "route")).reasonCodes).toContain("project_network_unavailable");
    }
});
