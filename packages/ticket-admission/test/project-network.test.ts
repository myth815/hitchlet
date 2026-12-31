import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { ExactAcquireRequest, EnvironmentAcquireRequest, ManagedNetworkSelection } from "@hitchlet/contracts";
import type { AdmissionFactsPort, NetworkAdmission, PreparedAdmission } from "@hitchlet/contracts/ticket-admission";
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
    return prepareAdmission(owner, request, facts, options, undefined, intent, undefined, preference);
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
});
