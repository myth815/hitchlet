import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type {
    AdmissionCommitCommand,
    AdmissionPersistence,
    EnvironmentChoice,
    NetworkAdmission,
    PlacementCandidateFacts,
    PlacementExecutionMode,
    PlacementSearch,
} from "@hitchlet/contracts/ticket-admission";
import { RequestAdmission, TicketCandidateMatcher } from "@hitchlet/ticket-admission";

it("freezes each authorized exit independently and never drops its project during mixed placement", async () =>
{
    const consumerId: string = randomUUID();
    const node: string = randomUUID();
    const other: string = randomUUID();
    const versionId: string = randomUUID();
    const networkId: string = randomUUID();
    const profile: string = randomUUID();
    let revisionId: string = randomUUID();
    const minimum: EnvironmentChoice["minimum"] = { cpuMillis: 500, memoryMiB: 512, scratchMiB: 0 };
    const submissions: AdmissionCommitCommand[] = [];
    let exit: string | undefined = "east";
    let grouped: boolean = false;
    let mode: PlacementExecutionMode = "docker";
    let gateway: boolean = true;
    let route: string = "east-route";
    const store: AdmissionPersistence = {
        consumer: async () => ({
            active: true, version: 1,
            authorization: { imageIds: "all", nodeIds: [node, other], networkProfileIds: [profile], storageProfileIds: [] },
            quota: { maxResources: minimum, maxQueuedTickets: null, maxLeaseTtlSeconds: 3600, maxLifetimeSeconds: 3600 },
        }),
        defaultNetworkProfile: async () => profile,
        environmentChoices: async () => [{ versionId, kind: "container", os: "linux", access: "none", minimum, cached: true }],
        imageVersion: async () => ({ imageId: versionId, status: "published", imageStatus: "active", ownerConsumerId: null }),
        imageAlias: async () => undefined,
        networkRevision: async () => ({
            revisionId, policy: { dockerMode: "filtered", ...(exit ? { exit } : {}), ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [] },
        }),
        authorizedDirectory: async () => [node, other].map((nodeId: string) => ({
            nodeId, machineId: nodeId, siteId: nodeId, provider: "docker", architecture: "arm64",
        })),
        lifecyclePolicy: async () => profile,
        networkDenyBaseline: async () => ({ revisionId, rules: [] }),
        storageRevision: async () => undefined,
        admissionReceipt: async () => undefined,
        rejectApplication: async (_consumer: string, _key: string, requestHash: string, code: string) => ({ ticketId: null, requestHash, rejectedCode: code }),
        withdrawAcquire: async () => Promise.reject(Error("unexpected withdrawal")),
        admit: async (command: AdmissionCommitCommand) =>
        {
            submissions.push(command);
            return { kind: "created", ticketId: command.issued.ticketId };
        },
    };
    const digest: string = "sha256:" + "a".repeat(64);
    const group: Record<string, unknown> = {
        bootstrap: { mechanism: "hitchlet-container-group-entrypoint-v1" },
        containerGroup: {
            gateway: {
                artifactRef: "gateway@" + digest, digest, mountPaths: [], stateMountPath: "/var/lib/gateway",
                resources: { cpuMillis: 100, memoryMiB: 48, scratchMiB: 0 }, networkCapability: "tun",
            },
            links: [{ from: "workload", to: "gateway", protocol: "tcp", ports: [80] }],
        },
    };
    const matcher: TicketCandidateMatcher = new TicketCandidateMatcher({
        schedulingCandidates: async (query: PlacementSearch): Promise<PlacementCandidateFacts[]> =>
        {
            expect(query.nodeIds).toEqual([node]);
            return [{
                nodeId: node, machineId: node, nodeVersion: 1, machineVersion: 1, poolId: node,
                poolVersion: 1, runtimeIdentityId: node, connectionRevisionId: revisionId,
                provider: "docker", executionMode: mode, executionConfigurationFence: "fixed", labels: {},
                capabilities: {
                    resourceKinds: ["container"], architectures: ["arm64"], guestOs: ["linux"],
                    verifiedNetworkProfileRevisionIds: [revisionId], verifiedStorageProfileRevisionIds: [],
                    cpuHardLimit: "verified", memoryHardLimit: "verified", networkPolicyEnforcement: "verified",
                },
                power: { standby: false, wakeForDemand: false },
                artifact: { id: versionId, guestOs: "linux", architecture: "arm64", minimum, requirements: grouped ? group : {}, accessRecipe: {} },
            }];
        },
        machineAdmission: async () => ({ reasonCodes: [] }),
    }, {
        executionEnabled: () => true, validAttestedCapability: () => true, environmentContractReason: () => null,
        supportsPlacementArtifactAccess: () => true,
    });
    const admission: RequestAdmission = RequestAdmission.from(store, matcher, {
        now: Date.now, id: randomUUID, onQueued: () => undefined,
        selectManagedNetwork: async (): Promise<NetworkAdmission | undefined> => gateway ? {
            networkId, ownerId: consumerId, access: { gatewayId: node, groupId: "team" }, nodeIds: [node],
            serviceNodeIds: [node],
            exits: { east: { fingerprint: route, nodeIds: [node] }, west: { fingerprint: "west-route", nodeIds: [node] } },
        } : undefined,
    });
    const preferences: Record<string, unknown> = { environment: { mode: "requirements", os: "linux" } };
    const exact: Record<string, unknown> = {
        image: { versionId }, resources: minimum, networkProfileId: profile, access: { protocol: "none" },
        network: { mode: "join", networkId },
    };
    expect((await admission.preview(consumerId, preferences)).eligibleNodeIds).toEqual([node]);
    expect(submissions).toHaveLength(0);
    await admission.acquire(consumerId, "implicit-network", preferences);
    route = "reconfigured";
    revisionId = randomUUID();
    exit = "west";
    await admission.acquire(consumerId, "same-network", exact);
    expect(submissions[0]?.frozenSelection).toMatchObject({ network: { exit: "east" }, exitFingerprint: "east-route" });
    expect(submissions[1]?.frozenSelection).toMatchObject({ network: { exit: "west" }, exitFingerprint: "west-route" });
    for (const submission of submissions)
    {
        expect(submission.prepared.contract.managedNetwork).toEqual({ networkId });
        expect(submission.prepared.contract.allowedNodeIds).toEqual([node]);
        expect(JSON.stringify(submission.prepared.contract)).not.toContain("-route");
    }
    const unsupported: Record<"code", string> = { code: "environment_unsupported" };
    await expect(admission.acquire(consumerId, "wrong-node", { ...exact, allowedNodeIds: [other] })).rejects.toMatchObject(unsupported);
    await expect(admission.acquire(consumerId, "published", { ...exact, access: { protocol: "ssh" } })).rejects.toMatchObject(unsupported);
    mode = "simulator";
    await expect(admission.acquire(consumerId, "simulated", exact)).rejects.toMatchObject(unsupported);
    mode = "docker";
    exit = "constructor";
    await expect(admission.acquire(consumerId, "unknown-exit", exact)).rejects.toMatchObject(unsupported);
    gateway = false;
    exit = "east";
    await expect(admission.acquire(consumerId, "no-gateway", preferences)).rejects.toMatchObject(unsupported);
    expect(submissions).toHaveLength(2);

    // A group can now publish its sole workload. Its gateway cannot own a designated exit.
    gateway = true;
    grouped = true;
    const service: Record<string, unknown> = { ...exact, projectServices: [{ protocol: "http", port: 80, alias: "web" }] };
    await expect(admission.acquire(consumerId, "group-exit", service)).rejects.toMatchObject(unsupported);
    exit = undefined;
    revisionId = randomUUID();
    expect((await admission.preview(consumerId, service)).eligibleNodeIds).toEqual([node]);
    await admission.acquire(consumerId, "group-directory", service);
    expect(submissions[2]?.prepared.contract).toMatchObject({
        managedNetwork: { networkId }, projectServices: service.projectServices,
    });
});
