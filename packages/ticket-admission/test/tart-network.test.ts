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

it("reserves a Linux VM project only on a configured Tart host through either acquisition form", async () =>
{
    const consumerId: string = randomUUID();
    const node: string = randomUUID();
    const other: string = randomUUID();
    const versionId: string = randomUUID();
    const networkId: string = randomUUID();
    const profile: string = randomUUID();
    const revisionId: string = randomUUID();
    const minimum: EnvironmentChoice["minimum"] = { cpuMillis: 1000, memoryMiB: 512, scratchMiB: 0 };
    const submissions: AdmissionCommitCommand[] = [];
    let isolated: boolean = false;
    let mode: PlacementExecutionMode = "tart";
    let gateway: boolean = true;

    const store: AdmissionPersistence = {
        consumer: async () => ({
            active: true, version: 1,
            authorization: { imageIds: "all", nodeIds: [node, other], networkProfileIds: [profile], storageProfileIds: [] },
            quota: { maxResources: minimum, maxQueuedTickets: null, maxLeaseTtlSeconds: 3600, maxLifetimeSeconds: 3600 },
        }),
        defaultNetworkProfile: async () => profile,
        environmentChoices: async () => [{ versionId, kind: "vm", os: "linux", access: "ssh", minimum, cached: true }],
        imageVersion: async () => ({ imageId: versionId, status: "published", imageStatus: "active", ownerConsumerId: null }),
        imageAlias: async () => undefined,
        networkRevision: async () => ({
            revisionId, policy: { tartMode: isolated ? "isolated" : "trusted_nat", ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [] },
        }),
        authorizedDirectory: async () => [node, other].map((nodeId: string) => ({
            nodeId, machineId: nodeId, siteId: nodeId, provider: "tart", architecture: "arm64",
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
    const matcher: TicketCandidateMatcher = new TicketCandidateMatcher({
        schedulingCandidates: async (query: PlacementSearch): Promise<PlacementCandidateFacts[]> =>
        {
            expect(query.nodeIds).toContain(node);
            return [{
                nodeId: node, machineId: node, nodeVersion: 1, machineVersion: 1, poolId: node,
                poolVersion: 1, runtimeIdentityId: node, connectionRevisionId: revisionId,
                provider: "tart", executionMode: mode, executionConfigurationFence: "fixed", labels: {},
                capabilities: {
                    resourceKinds: ["vm"], expiresAt: new Date(Date.now() + 60_000).toISOString(), supportedAccess: ["ssh"], architectures: ["arm64"], guestOs: ["linux"],
                    verifiedNetworkProfileRevisionIds: [revisionId], verifiedStorageProfileRevisionIds: [],
                    cpuHardLimit: "verified", memoryHardLimit: "verified", networkPolicyEnforcement: "verified",
                },
                power: { standby: false, wakeForDemand: false },
                artifact: { id: versionId, guestOs: "linux", architecture: "arm64", minimum, requirements: {}, accessRecipe: {} },
            }];
        },
        machineAdmission: async () => ({ reasonCodes: [] }),
    }, {
        executionEnabled: () => true, validAttestedCapability: () => true, environmentContractReason: () => null,
        supportsPlacementArtifactAccess: () => true,
    });
    const admission: RequestAdmission = RequestAdmission.from(store, matcher, {
        now: Date.now, id: randomUUID, onQueued: () => undefined,
        selectManagedNetwork: async (): Promise<NetworkAdmission> => ({
            networkId, ownerId: consumerId, access: { gatewayId: node, groupId: "team" }, nodeIds: [node],
            ...(gateway && { guestNodeIds: [node] }),
        }),
    });
    const network: Record<string, unknown> = { mode: "join", networkId };
    const requirements: Record<string, unknown> = { environment: { mode: "requirements", os: "linux" }, network, networkProfileId: profile };
    const vm: Record<string, unknown> = { kind: "vm", image: { versionId }, resources: minimum, networkProfileId: profile };
    const exact: Record<string, unknown> = { ...vm, network };
    expect((await admission.preview(consumerId, requirements)).eligibleNodeIds).toEqual([node]);
    await admission.acquire(consumerId, "requirements", requirements);
    await admission.acquire(consumerId, "exact", exact);
    expect(submissions).toHaveLength(2);
    for (const submission of submissions)
    {
        expect(submission.prepared.contract).toMatchObject({
            managedNetwork: { networkId }, kind: "vm", guestOs: "linux", networkProfileId: profile,
            allowedNodeIds: [node], allowedProviders: ["tart"],
        });
        expect(submission.frozenSelection).toMatchObject({ network: { mode: "trusted_nat", enforcement: "tart_nat" } });
    }
    const unsupported: Record<string, unknown> = { code: "environment_unsupported" };
    await expect(admission.acquire(consumerId, "wrong-node", { ...exact, allowedNodeIds: [other] })).rejects.toMatchObject(unsupported);
    await expect(admission.acquire(consumerId, "darwin", { ...exact, guestOs: "macos" })).rejects.toMatchObject(unsupported);
    isolated = true;
    await expect(admission.acquire(consumerId, "isolated", exact)).rejects.toMatchObject(unsupported);
    isolated = false;
    mode = "simulator";
    await expect(admission.acquire(consumerId, "simulated", exact)).rejects.toMatchObject(unsupported);
    mode = "tart";
    gateway = false;
    await expect(admission.acquire(consumerId, "no-gateway", requirements)).rejects.toMatchObject(unsupported);
    await admission.acquire(consumerId, "ordinary", vm);
    expect(submissions).toHaveLength(3);
    expect(submissions[2]?.prepared.contract.managedNetwork).toBeUndefined();
});
