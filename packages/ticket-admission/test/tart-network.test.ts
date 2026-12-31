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

it.each([
    { provider: "tart", os: "linux" },
    { provider: "hyperv", os: "linux" },
    { provider: "tart", os: "macos" },
] as const)("reserves a $os VM project only on the configured $provider family through either acquisition form", async ({ provider, os }) =>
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
    const architecture: "arm64" | "amd64" = provider === "tart" ? "arm64" : "amd64";
    let mechanism: string = provider + "-guest-bootstrap-v1";
    let mode: PlacementExecutionMode = provider;
    let exit: boolean = false;
    let configured: "tart" | "hyperv" | undefined = provider;

    const store: AdmissionPersistence = {
        consumer: async () => ({
            active: true, version: 1,
            authorization: { imageIds: "all", nodeIds: [node, other], networkProfileIds: [profile], storageProfileIds: [] },
            quota: { maxResources: minimum, maxQueuedTickets: null, maxLeaseTtlSeconds: 3600, maxLifetimeSeconds: 3600 },
        }),
        defaultNetworkProfile: async () => profile,
        environmentChoices: async () => [{ versionId, kind: "vm", os, access: "ssh", minimum, cached: true }],
        imageVersion: async () => ({ imageId: versionId, status: "published", imageStatus: "active", ownerConsumerId: null }),
        imageAlias: async () => undefined,
        networkRevision: async () => ({
            revisionId, policy: {
                ...(exit ? { exit: "east", dockerMode: "filtered" } : { tartMode: isolated ? "isolated" : "trusted_nat" }),
                ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [],
            },
        }),
        authorizedDirectory: async () => [node, other].map((nodeId: string) => ({
            nodeId, machineId: nodeId, siteId: nodeId, provider, architecture,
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
                provider, executionMode: mode, executionConfigurationFence: "fixed", labels: {},
                capabilities: {
                    resourceKinds: ["vm"], expiresAt: new Date(Date.now() + 60_000).toISOString(), supportedAccess: ["ssh"], architectures: [architecture], guestOs: [os],
                    verifiedNetworkProfileRevisionIds: [revisionId], verifiedStorageProfileRevisionIds: [],
                    cpuHardLimit: "verified", memoryHardLimit: "verified", networkPolicyEnforcement: "verified",
                },
                power: { standby: false, wakeForDemand: false },
                artifact: {
                    id: versionId, guestOs: os, architecture, minimum,
                    requirements: { bootstrap: { mechanism, contractVersion: "1", identityReset: true } },
                    accessRecipe: { accessProtocols: ["ssh"], ports: [22] },
                },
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
            networkId, ownerId: consumerId, access: { gatewayId: node, groupId: "team" }, nodeIds: [node, other],
            ...(configured === "tart" && os === "linux" && { guestNodeIds: [node] }),
            ...(configured === "tart" && os === "macos" && { macosGuestNodeIds: [node], serviceNodeIds: [node] }),
            ...(configured === "hyperv" && { hypervGuestNodeIds: [node] }),
            exits: { east: { nodeIds: [node], fingerprint: "a".repeat(64) } },
        }),
    });
    const network: Record<string, unknown> = { mode: "join", networkId };
    const requirements: Record<string, unknown> = { environment: { mode: "requirements", os }, network, networkProfileId: profile };
    const vm: Record<string, unknown> = { kind: "vm", image: { versionId }, resources: minimum, networkProfileId: profile };
    const exact: Record<string, unknown> = { ...vm, network, ...(os === "macos" && { guestOs: os }) };
    expect((await admission.preview(consumerId, requirements)).eligibleNodeIds).toEqual([node]);
    await admission.acquire(consumerId, "requirements", requirements);
    await admission.acquire(consumerId, "exact", exact);
    await admission.acquire(consumerId, "new", { ...exact, network: { mode: "new", name: "Project", lifetime: "while_in_use" } });
    expect(submissions).toHaveLength(3);
    for (const submission of submissions)
    {
        expect(submission.prepared.contract).toMatchObject({
            managedNetwork: { networkId }, kind: "vm", guestOs: os, networkProfileId: profile,
            allowedNodeIds: [node], allowedProviders: [provider], allowedArchitectures: [architecture], access: { protocol: "ssh" },
        });
        expect(submission.frozenSelection).toMatchObject({ network: { mode: "trusted_nat", verificationRequired: false } });
        expect(submission.prepared.contract.managedNetwork).toEqual({ networkId });
        if (provider === "tart")
        {
            expect(submission.frozenSelection).toMatchObject({ network: { enforcement: "tart_nat" } });
        }
    }
    const unsupported: Record<string, unknown> = { code: "environment_unsupported" };
    await expect(admission.acquire(consumerId, "wrong-node", { ...exact, allowedNodeIds: [other] })).rejects.toMatchObject(unsupported);
    await expect(admission.acquire(consumerId, "wrong-system", { ...exact, guestOs: os === "linux" ? "macos" : "linux" })).rejects.toMatchObject(unsupported);
    await expect(admission.acquire(consumerId, "windows", { ...exact, guestOs: "windows" })).rejects.toMatchObject(unsupported);
    await expect(admission.acquire(consumerId, "rdp", { ...exact, access: { protocol: "rdp" } })).rejects.toMatchObject(unsupported);
    await expect(admission.acquire(consumerId, "no-access", { ...requirements, access: { protocol: "none" } })).rejects.toMatchObject(unsupported);
    const service: Record<string, unknown> = { ...exact, projectServices: [{ protocol: "http", port: 80, alias: "app" }] };
    if (os === "macos")
    {
        await admission.acquire(consumerId, "service", service);
        expect(submissions[3]?.prepared.contract.projectServices).toEqual(service.projectServices);
    }
    else
    {
        await expect(admission.acquire(consumerId, "service", service)).rejects.toMatchObject(unsupported);
    }
    const otherArch: string = architecture === "arm64" ? "amd64" : "arm64";
    await expect(admission.acquire(consumerId, "wrong-arch", { ...exact, allowedArchitectures: [otherArch] })).rejects.toMatchObject(unsupported);
    if (provider === "hyperv")
    {
        mechanism = "hyperv-platform-ubuntu-v1";
        await expect(admission.acquire(consumerId, "infrastructure", exact)).rejects.toMatchObject(unsupported);
        mechanism = "hyperv-guest-bootstrap-v1";
    }
    exit = true;
    await expect(admission.acquire(consumerId, "exit", exact)).rejects.toMatchObject(unsupported);
    exit = false;
    isolated = true;
    await expect(admission.acquire(consumerId, "isolated", exact)).rejects.toMatchObject(unsupported);
    isolated = false;
    mode = "simulator";
    await expect(admission.acquire(consumerId, "simulated", exact)).rejects.toMatchObject(unsupported);
    mode = provider;
    configured = provider === "tart" ? "hyperv" : "tart";
    await expect(admission.acquire(consumerId, "wrong-family", exact)).rejects.toMatchObject(unsupported);
    configured = undefined;
    await expect(admission.acquire(consumerId, "no-gateway", requirements)).rejects.toMatchObject(unsupported);
    await admission.acquire(consumerId, "ordinary", { ...vm, guestOs: os });
    expect(submissions).toHaveLength(os === "macos" ? 5 : 4);
    expect(submissions.at(-1)?.prepared.contract.managedNetwork).toBeUndefined();
});
