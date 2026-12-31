import type { StartupTool } from "@hitchlet/contracts";
import type {
    ClaimedOperation,
    ExecutionPort,
    FrozenProvisionInputs,
    ProvisionContractBinding,
    ProvisionPlan,
} from "@hitchlet/execution-contract";
import { FrozenProvisionPlanner, type OperationWorkerStore } from "@hitchlet/execution-engine";
import { expect, it, vi, type Mock } from "vitest";

const claim: ClaimedOperation = {
    id: "original-operation",
    allocationId: "original-allocation",
    nodeId: "original-node",
    kind: "allocation.provision",
    purpose: "validation",
    ticketId: null,
    validationId: "original-validation",
    version: 3,
    generation: 1,
    controlVersion: 1,
    allocationControlVersion: 1,
    desiredState: "present",
    deadlineMs: 10_000,
    attemptCount: 1,
    resolvedContractId: null,
    connectionRevisionId: "original-connection",
    imageArtifactId: "original-artifact",
    ownerToken: "original-claim",
    intent: { executionMode: "simulator" },
    result: {},
};

const amounts: ProvisionPlan["resources"]["request"] = {
    cpuMillis: 1000,
    memoryMiB: 512,
    scratchMiB: 0,
};

const inputs: FrozenProvisionInputs = {
    request: {},
    acceptance: {
        selectionHash: "original-selection",
        resources: {
            request: amounts,
            limit: amounts,
            isolation: "shared_kernel",
            scratchEnforcement: "best_effort",
            accelerators: [],
        },
        network: {
            grantId: "original-network-grant",
            networkProfileRevisionId: "original-network-revision",
            platformDenyRevisionId: "original-deny",
            mode: "isolated_bridge",
            ipv6: "disabled",
            allowedEgress: [],
            allowedIngressSourceCidrs: [],
            managementDenyRules: [],
            enforcement: "docker_bridge",
            verificationRequired: false,
        },
        storage: [{
            grantId: "original-storage-grant",
            grantRevision: 1,
            storageProfileRevisionId: "original-storage-revision",
            protocol: "local",
            authorizedSubpath: "test",
            approvedSourceRef: "source",
            mountPath: "/workspace/data",
            mode: "read_only",
        }],
    },
    runtimeConfig: { executionMode: "simulator" },
    nodeId: "original-node",
    nodeVersion: 4,
    subjectVersion: 5,
    runtimeIdentityId: "original-runtime",
    artifactRef: "fixture",
    artifactDigest: "sha256:fixture",
    guestOs: "linux",
    architecture: "amd64",
    requirements: {},
    access: {},
    resolvedContractId: null,
};

it("reuses a single bound snapshot for the original plan and its checked mount bindings", async () =>
{
    const provisionInputs: Mock<OperationWorkerStore["provisionInputs"]> = vi.fn<OperationWorkerStore["provisionInputs"]>();
    const resolvedContract: Mock<OperationWorkerStore["resolvedContract"]> = vi.fn<OperationWorkerStore["resolvedContract"]>();
    const bindResolvedContract: Mock<OperationWorkerStore["bindResolvedContract"]> = vi.fn<OperationWorkerStore["bindResolvedContract"]>();
    const resolveMounts: Mock<NonNullable<ExecutionPort["resolveMounts"]>> = vi.fn<NonNullable<ExecutionPort["resolveMounts"]>>();
    const planner: FrozenProvisionPlanner = new FrozenProvisionPlanner(
        { provisionInputs, resolvedContract, bindResolvedContract },
        "original-installation",
        (): number => 100,
        resolveMounts,
    );
    provisionInputs.mockResolvedValueOnce(inputs);
    const initial: ProvisionPlan = await planner.resolve(claim, claim.id);
    expect(initial.identity.operationId).toBe(claim.id);
    expect(initial.resolved.mounts).toHaveLength(1);
    expect(initial.access.ports).toEqual([22]);
    expect(resolvedContract).not.toHaveBeenCalled();
    const originalBind: ProvisionContractBinding | undefined = bindResolvedContract.mock.calls[0]?.[0];
    expect(originalBind).toMatchObject({
        operationId: claim.id,
        operationVersion: claim.version,
        ownerToken: claim.ownerToken,
        nodeVersion: inputs.nodeVersion,
        subjectVersion: inputs.subjectVersion,
        selectionHash: "original-selection",
        now: 100,
    });

    provisionInputs.mockResolvedValue({ ...inputs, resolvedContractId: initial.resolved.id });
    resolvedContract
        .mockResolvedValueOnce({
            contractHash: initial.resolved.contractHash,
            nodeId: inputs.nodeId,
            selectionHash: initial.resolved.selectionHash,
            storageBindings: initial.resolved.mounts,
        })
        .mockRejectedValue(new Error("must not reread the binding after restoring its mounts"));
    const replay: ProvisionPlan = await planner.resolve(claim, claim.id);
    expect(replay).toEqual(initial);
    expect(resolveMounts).not.toHaveBeenCalled();
    expect(resolvedContract).toHaveBeenCalledExactlyOnceWith(initial.resolved.id);
    expect(bindResolvedContract).toHaveBeenCalledOnce();
});

it("refuses two different frozen execution modes before requesting a native effect", async () =>
{
    const resolvedContract: Mock<OperationWorkerStore["resolvedContract"]> = vi.fn<OperationWorkerStore["resolvedContract"]>();
    const bindResolvedContract: Mock<OperationWorkerStore["bindResolvedContract"]> = vi.fn<OperationWorkerStore["bindResolvedContract"]>();
    const resolveMounts: Mock<NonNullable<ExecutionPort["resolveMounts"]>> = vi.fn<NonNullable<ExecutionPort["resolveMounts"]>>();
    const planner: FrozenProvisionPlanner = new FrozenProvisionPlanner(
        {
            provisionInputs: async (): Promise<FrozenProvisionInputs> => inputs,
            resolvedContract,
            bindResolvedContract,
        },
        "original-installation",
        (): number => 100,
        resolveMounts,
    );
    await expect(planner.resolve({ ...claim, intent: { executionMode: "hyperv" } }, claim.id))
        .rejects.toThrow("Frozen execution configuration disagrees with operation intent");
    expect(resolvedContract).not.toHaveBeenCalled();
    expect(bindResolvedContract).not.toHaveBeenCalled();
    expect(resolveMounts).not.toHaveBeenCalled();
});

it.each(["tenant", "validation"] as const)("freezes explicit startup tools with node requirements for %s", async purpose =>
{
    const id: string = "00000000-0000-4000-8000-000000000001";
    const startupTools: StartupTool[] = [{ toolId: "node", version: "24.22.3" }, { toolId: "pnpm", version: "11.25.0" }];
    const validation: Readonly<Record<string, unknown>> = { ...inputs.acceptance, storage: [], request: { startupTools } };
    const frozen: FrozenProvisionInputs = {
        ...inputs, acceptance: validation,
        runtimeConfig: { executionMode: "docker", runtimeProfile: { toolSession: { required: ["python@3.14.11"] } } },
        request: {
            image: { versionId: id }, resources: inputs.acceptance.resources, networkProfileId: id, kind: "container",
            allowedArchitectures: ["amd64"], allowedProviders: ["docker"], locality: "local_only", siteIds: ["local"],
            requiredLabels: {}, requiredCapabilities: [], storage: [], access: { protocol: "none" },
            lease: { requestedSeconds: 60, maximumLifetimeSeconds: 120, queueTimeoutSeconds: 60, provisioningTimeoutSeconds: 60, expiryPolicyId: id, maximumTtlSeconds: 120 },
            labels: {}, startupTools,
        },
    };
    const planner: FrozenProvisionPlanner = new FrozenProvisionPlanner({
        provisionInputs: async () => frozen,
        resolvedContract: vi.fn(), bindResolvedContract: vi.fn(),
    }, "original-installation", () => 100, undefined);
    const operation: ClaimedOperation = {
        ...claim, purpose, ...(purpose === "tenant" ? { ticketId: id, validationId: null } : {}),
        intent: { executionMode: "docker" },
    };
    const result: ProvisionPlan = await planner.resolve(operation, operation.id);
    expect(result.runtimeConfig).toMatchObject({
        requestedStartupTools: startupTools,
        runtimeProfile: { toolSession: { required: ["node@24.22.3", "pnpm@11.25.0", "python@3.14.11"] } },
    });
});

it.each([
    ["tart", "tart_nat", "arm64"],
    ["hyperv", "hyperv_nat", "amd64"],
] as const)("uses the registered %s native attachment without changing original authorization", async (executionMode, enforcement, architecture) =>
{
    const network: {
    /** Selected checkout or network mode in the test fixture. */
    mode: string;
    /** Expected network enforcement mode. */
    enforcement: string;
    /** Expected IPv6 behavior. */
    ipv6: string; } = {
        ...inputs.acceptance.network as object,
        mode: "trusted_nat",
        enforcement: "tart_nat",
        ipv6: "not_enforced",
    };
    const frozen: FrozenProvisionInputs = {
        ...inputs, architecture,
        acceptance: { ...inputs.acceptance, network, storage: [], resources: {
            request: amounts, limit: amounts, isolation: "virtual_machine", scratchEnforcement: "best_effort", accelerators: [],
        } },
        runtimeConfig: { executionMode },
    };
    const planner: FrozenProvisionPlanner = new FrozenProvisionPlanner({
        provisionInputs: async () => frozen,
        resolvedContract: vi.fn(), bindResolvedContract: vi.fn(),
    }, "original-installation", () => 100, undefined);
    const result: ProvisionPlan = await planner.resolve({ ...claim, intent: { executionMode } }, claim.id);
    expect(result.resolved.network).toMatchObject({
        grantId: "original-network-grant", revisionId: "original-network-revision",
        mode: "trusted_nat", enforcement, verificationRequired: false,
    });
    expect(network.enforcement).toBe("tart_nat");
});
