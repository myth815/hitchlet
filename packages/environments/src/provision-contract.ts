import { createHash } from "node:crypto";
import type { ProviderPlacementRequest, ProvisionPlan } from "@hitchlet/execution-contract";

/** Resolved component inputs to the environment contract. */
type ProvisionComponents = Readonly<Pick<ProvisionPlan["resolved"], "selectionHash" | "network" | "mounts" | "checkout"> & {
    /** Previously bound contract, if this is a replay. */
    boundId: string | null;
    /** Node over which the incoming plans were resolved. */
    nodeId: string;
}>;

/**
 * Assembles an environment plan from its fixed identity and resolved component inputs.
 * @param plan - Frozen identity, artifact, resources, and bootstrap and access configuration.
 * @param components - The selected node and its network and storage plans.
 * @returns The plan and deterministic resolved contract identity used by the provider.
 */
export function assembleProvisionPlan(plan: Omit<ProvisionPlan, "resolved">, components: ProvisionComponents): ProvisionPlan
{
    const { boundId, nodeId, selectionHash, network, mounts, checkout }: ProvisionComponents = components;
    return {
        ...plan,
        resolved: {
            id: boundId ?? `d04-${createHash("sha256").update(plan.identity.allocationId).digest("hex").slice(0, 32)}`,
            contractHash: hashProvisionContract(plan, nodeId, selectionHash, network, mounts, checkout),
            selectionHash,
            network,
            mounts,
            ...(checkout ? { checkout } : {}),
        },
    };
}

/**
 * Replaces provisional mount bindings with confirmed runtime mount facts.
 * @param plan - Unbound plan used to ask the runtime to resolve its mounts.
 * @param nodeId - The node whose runtime confirmed the actual source paths.
 * @param mounts - Validated runtime mount bindings.
 * @returns The plan whose contract hash now covers the confirmed mounts.
 */
export function withResolvedProvisionMounts(plan: ProvisionPlan, nodeId: string, mounts: ProvisionPlan["resolved"]["mounts"]): ProvisionPlan
{
    const { selectionHash, network, checkout }: ProvisionPlan["resolved"] = plan.resolved;
    return {
        ...plan,
        resolved: {
            ...plan.resolved,
            mounts,
            contractHash: hashProvisionContract(plan, nodeId, selectionHash, network, mounts, checkout),
        },
    };
}

/**
 * Hashes the original persisted contract representation in its established key order.
 * @param plan - - The fixed artifact and requested resources.
 * @param nodeId - - The selected scheduling node.
 * @param selectionHash - - Hash of the accepted resource and profile selection.
 * @param network - - Provider-facing network contract.
 * @param mounts - - Provider-facing mount bindings.
 * @param checkout - Exact accepted checkout selection.
 * @returns SHA-256 digest of the environment contract.
 */
function hashProvisionContract(
    plan: Pick<ProvisionPlan, "artifact" | "resources" | "containerGroup">,
    nodeId: string,
    selectionHash: string,
    network: ProvisionPlan["resolved"]["network"],
    mounts: ProvisionPlan["resolved"]["mounts"],
    checkout?: ProvisionPlan["resolved"]["checkout"],
): string
{
    return createHash("sha256").update(JSON.stringify({
        selectionHash,
        nodeId,
        artifact: plan.artifact,
        resources: plan.resources,
        network,
        mounts,
        ...(checkout ? { checkout } : {}),
        ...(plan.containerGroup === undefined ? {} : { containerGroup: plan.containerGroup }),
    })).digest("hex");
}

/**
 * Checks the common placement requirements for the SSH virtual machine providers.
 * @param request - Normalized request submitted for placement.
 * @returns Whether the request fits the shared VM resource and access contract.
 */
export function supportsSshVirtualMachineContract(request: ProviderPlacementRequest): boolean
{
    return request.resources.request.cpuMillis % 1000 === 0 &&
        request.resources.isolation === "virtual_machine" &&
        request.resources.scratchEnforcement === "best_effort" &&
        request.access.protocol === "ssh" &&
        request.storage.length === 0;
}
