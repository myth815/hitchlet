import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { AcceleratorRequirement, ManagedNetworkSelection } from "@hitchlet/contracts";
import type {
    AdmissionCommitCommand,
    AdmissionPersistence,
    EnvironmentChoice,
    NetworkAdmission,
    PlacementCandidateFacts,
    PlacementDirectory,
    PlacementExecutionMode,
    PlacementSearch,
} from "@hitchlet/contracts/ticket-admission";
import { RequestAdmission, TicketCandidateMatcher } from "@hitchlet/ticket-admission";
import type { EnvironmentDisks, EnvironmentPlacementFacts } from "@hitchlet/scheduling";

/** Input seen by the registered combined placement check. */
type PlacementObservation = Parameters<NonNullable<ConstructorParameters<typeof TicketCandidateMatcher>[1]["observeEnvironment"]>>[0];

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
    const choices: EnvironmentChoice[] = [{ versionId, kind: "vm", os, access: "ssh", minimum, cached: true }];
    let isolated: boolean = false;
    let optIn: boolean = false;
    let publish: boolean = true;
    let alternate: boolean = false;
    let ipv6: string = "disabled";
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
        environmentChoices: async () => choices,
        imageVersion: async () => ({ imageId: versionId, status: "published", imageStatus: "active", ownerConsumerId: null }),
        imageAlias: async () => undefined,
        networkRevision: async () => ({
            revisionId, policy: {
                ...(exit ? { exit: "east", dockerMode: "filtered" } : { tartMode: isolated ? "isolated" : "trusted_nat" }),
                ipv6, allowedEgress: [], allowedIngressSourceCidrs: [],
            },
        }),
        authorizedDirectory: async (version: string, _nodes?: readonly string[], platform?: Pick<EnvironmentChoice, "kind" | "os">) =>
        {
            expect(version).toBe(versionId);
            if (platform && !choices.some((entry: EnvironmentChoice): boolean => entry.os === platform.os))
            {
                return [];
            }
            return [node, other].map((nodeId: string) => ({
                nodeId, machineId: nodeId, siteId: nodeId, provider, architecture,
            }));
        },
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
    const directory: PlacementDirectory = {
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
                    id: versionId, guestOs: alternate ? "linux" : os, architecture, minimum,
                    requirements: { bootstrap: { mechanism, contractVersion: "1", identityReset: true } },
                    accessRecipe: { accessProtocols: ["ssh"], ports: [22] },
                },
            }];
        },
        machineAdmission: async () => ({ reasonCodes: [] }),
    };
    const checks: ConstructorParameters<typeof TicketCandidateMatcher>[1] = {
        executionEnabled: () => true, validAttestedCapability: () => true, environmentContractReason: () => null,
        supportsPlacementArtifactAccess: () => true,
    };
    const matcher: TicketCandidateMatcher = new TicketCandidateMatcher(directory, checks);
    const options: Parameters<typeof RequestAdmission.from>[2] = {
        now: Date.now, id: randomUUID, onQueued: () => undefined,
        selectManagedNetwork: async (_owner: string, selection?: ManagedNetworkSelection): Promise<NetworkAdmission | undefined> => optIn && !selection ? undefined : ({
            networkId, ownerId: consumerId, access: { gatewayId: node, groupId: "team" }, nodeIds: [node, other],
            ...(selection?.mode === "new" && { create: { name: selection.name, lifetime: selection.lifetime } }),
            ...(configured === "tart" && { guestNodeIds: os === "linux" ? [node] : [other] }),
            ...(configured === "tart" && os === "macos" && { macosGuestNodeIds: [node], ...(publish && { serviceNodeIds: [node] }) }),
            ...(configured === "hyperv" && { hypervGuestNodeIds: [node] }),
            exits: { east: { nodeIds: [node], fingerprint: "a".repeat(64) } },
        }),
    };
    const admission: RequestAdmission = RequestAdmission.from(store, matcher, options);
    const network: Record<string, unknown> = { mode: "join", networkId };
    const requirements: Record<string, unknown> = { environment: { mode: "requirements", os }, network, networkProfileId: profile };
    const vm: Record<string, unknown> = { kind: "vm", image: { versionId }, resources: minimum, networkProfileId: profile };
    const exact: Record<string, unknown> = { ...vm, network, ...(os === "macos" && { guestOs: os }) };
    expect((await admission.preview(consumerId, requirements)).eligibleNodeIds).toEqual([node]);
    await admission.acquire(consumerId, "requirements", requirements);
    await admission.acquire(consumerId, "exact", exact);
    await admission.acquire(consumerId, "new", { ...exact, network: { mode: "new", name: "Project", lifetime: "while_in_use" } });
    await admission.acquire(consumerId, "image-default", { ...vm, network });
    await admission.acquire(consumerId, "preferred-image", { environment: { mode: "image", versionId }, network });
    expect(submissions).toHaveLength(5);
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
        expect(submissions.at(-1)?.prepared.contract.projectServices).toEqual(service.projectServices);
        const declaration: Record<string, unknown> = { projectServices: service.projectServices };
        const implicit: Record<string, unknown> = { ...vm, ...declaration };
        await admission.acquire(consumerId, "implicit-preference", { environment: requirements.environment, ...declaration });
        expect(submissions.at(-1)?.prepared.contract.guestOs).toBe("macos");
        optIn = true;
        for (const input of [implicit, { environment: requirements.environment, ...declaration }])
        {
            await admission.acquire(consumerId, randomUUID(), input);
            expect(submissions.at(-1)?.prepared).toMatchObject({
                managedNetwork: { create: { lifetime: "while_in_use" } },
                contract: { guestOs: "macos", access: { protocol: "ssh" }, ...declaration },
            });
        }
        publish = false;
        await expect(admission.acquire(consumerId, "no-directory", implicit)).rejects.toMatchObject(unsupported);
        publish = true;
        ipv6 = "verified_equivalent";
        await expect(admission.acquire(consumerId, "incompatible-directory", implicit)).rejects.toMatchObject(unsupported);
        ipv6 = "disabled";
        optIn = false;
        choices.unshift({ versionId, kind: "vm", os: "linux", access: "ssh", minimum, cached: true });
        const pinned: Record<string, unknown> = { ...vm, network, allowedNodeIds: [node] };
        await admission.acquire(consumerId, "multi-platform", pinned);
        expect(submissions.at(-1)?.prepared.contract.guestOs).toBe("macos");
        await expect(admission.acquire(consumerId, "must-keep-linux", { ...pinned, guestOs: "linux" })).rejects.toMatchObject(unsupported);
        alternate = true;
        await expect(admission.acquire(consumerId, "changed-artifact", exact)).rejects.toMatchObject(unsupported);
        alternate = false;
        choices.shift();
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
    expect(submissions).toHaveLength(os === "macos" ? 11 : 6);
    expect(submissions.at(-1)?.prepared.contract.managedNetwork).toBeUndefined();

    const disks: EnvironmentDisks = {
        checkoutId: randomUUID(),
        system: { versionId: "system-at-return", imageVersionId: versionId, kind: "vm", os, architecture, digests: ["system"] },
        workspaces: [
            { slotId: "tools", name: "Tools", versionId: "tools-at-return", digests: ["tools"] },
            { slotId: "source", name: "Source", versionId: "source-at-return", digests: ["source"] },
        ],
        restoreExecution: "off",
    };
    const checked: PlacementObservation[] = [];
    const versioned: TicketCandidateMatcher = new TicketCandidateMatcher(directory, {
        ...checks,
        observeEnvironment: async (input: PlacementObservation): Promise<EnvironmentPlacementFacts> =>
        {
            checked.push(input);
            return { disk: { kind: "ready", fence: "network-and-disks" }, locations: new Map<string, "local">([
                ["system", "local"], ["tools", "local"], ["source", "local"],
            ]) };
        },
    });
    const versionedAdmission: RequestAdmission = RequestAdmission.from(store, versioned, {
        ...options, resolveEnvironmentDisks: async () => disks,
    });
    await expect(versionedAdmission.acquire(consumerId, "versioned-without-network", requirements)).rejects.toMatchObject(unsupported);
    configured = provider;
    expect((await versionedAdmission.preview(consumerId, requirements)).eligibleNodeIds).toEqual([node]);
    await versionedAdmission.acquire(consumerId, "versioned", requirements);
    expect(checked).toHaveLength(2);
    expect(checked[0]).toEqual(expect.objectContaining({
        disks,
        networkRevisionId: revisionId,
        contract: expect.objectContaining({ guestOs: os, managedNetwork: { networkId }, allowedArchitectures: [architecture] }),
    }));
    expect(checked[0]?.contract).toEqual(checked[1]?.contract);
    expect(submissions.at(-1)?.frozenSelection.environmentDisks).toEqual(disks);

    const savedExact: {
    /** Retained checkout or selected checkout provisioning intent. */
    checkout: {
    /** Selected checkout or network mode in the test fixture. */
    mode: string;
    /** Exact retained checkout selected by the fixture. */
    checkoutId: string | undefined; }; } = { ...exact, checkout: { mode: "checkout", checkoutId: disks.checkoutId } };
    expect((await versionedAdmission.preview(consumerId, savedExact)).eligibleNodeIds).toEqual([node]);
    await versionedAdmission.acquire(consumerId, "saved-exact", savedExact);
    expect(checked).toHaveLength(4);
    expect(submissions.at(-1)?.frozenSelection.environmentDisks).toEqual(disks);
    await expect(versionedAdmission.acquire(consumerId, "wrong-exact-system", {
        ...savedExact, image: { versionId: randomUUID() },
    })).rejects.toMatchObject(unsupported);
    await expect(versionedAdmission.acquire(consumerId, "wrong-exact-checkout", {
        ...savedExact, checkout: { mode: "checkout", checkoutId: randomUUID() },
    })).rejects.toMatchObject(unsupported);

    configured = provider;
    const accelerator: AcceleratorRequirement = { api: "cuda", minimumMemoryMiB: 4096, requiredFeatures: ["fixture-capability"] };
    const accelerated: Record<string, unknown> = { ...exact, resources: { ...minimum, accelerators: [accelerator] } };
    await expect(admission.acquire(consumerId, "accelerator-unverified", accelerated)).rejects.toThrow("Accelerator requests are not supported");
    await versionedAdmission.preview(consumerId, accelerated);
    await versionedAdmission.acquire(consumerId, "accelerator-verified", accelerated);
    expect(checked.slice(4).map(({ contract }: PlacementObservation) => contract.resources.accelerators)).toEqual([[accelerator], [accelerator]]);

});
