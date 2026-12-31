import type { ProvisionNetworkAttachment } from "@hitchlet/resources/network";

/** Simulator mode registration with its exact provider and environment types. */
interface SimulatorExecutionDefinition
{
    /** Provider family used by simulator execution. */
    readonly provider: "docker";
    /** Environment kind accepted by simulator execution. */
    readonly kind: "container";
    /** Native network attachment supported by this registered adapter. */
    readonly network: ProvisionNetworkAttachment;
}

/** Docker mode registration with its exact provider and environment types. */
interface DockerExecutionDefinition
{
    /** Provider family used by container execution. */
    readonly provider: "docker";
    /** Environment kind accepted by container execution. */
    readonly kind: "container";
    /** Native network attachment supported by this registered adapter. */
    readonly network: ProvisionNetworkAttachment;
}

/** Tart mode registration with its exact provider and environment types. */
interface TartExecutionDefinition
{
    /** Provider family used by Tart execution. */
    readonly provider: "tart";
    /** Environment kind accepted by Tart execution. */
    readonly kind: "vm";
    /** Native network attachment supported by this registered adapter. */
    readonly network: ProvisionNetworkAttachment;
}

/** Hyper-V mode registration with its exact provider and environment types. */
interface HypervExecutionDefinition
{
    /** Provider family used by Hyper-V execution. */
    readonly provider: "hyperv";
    /** Environment kind accepted by Hyper-V execution. */
    readonly kind: "vm";
    /** Native network attachment supported by this registered adapter. */
    readonly network: ProvisionNetworkAttachment;
}

/** Complete set of backend execution modes supported by this application. */
interface ExecutionDefinitions
{
    /** Deterministic local provider used by isolated tests. */
    readonly simulator: SimulatorExecutionDefinition;
    /** Docker container execution. */
    readonly docker: DockerExecutionDefinition;
    /** Tart backed virtual machine execution. */
    readonly tart: TartExecutionDefinition;
    /** Hyper-V backed virtual machine execution. */
    readonly hyperv: HypervExecutionDefinition;
}

/** Registered execution paths and their accepted environment kinds. */
export const executionDefinitions: ExecutionDefinitions = {
    simulator: { provider: "docker", kind: "container", network: {
        isolatedBridge: ["docker_bridge", "docker_iptables"], guestProject: false, isolatedProject: false,
    } },
    docker: { provider: "docker", kind: "container", network: {
        isolatedBridge: ["docker_bridge", "docker_iptables"], guestProject: false, isolatedProject: false,
    } },
    tart: { provider: "tart", kind: "vm", network: {
        isolatedVm: "tart_agent", trustedNat: "tart_nat", guestProject: true, isolatedProject: true,
    } },
    hyperv: { provider: "hyperv", kind: "vm", network: {
        trustedNat: "hyperv_nat", guestProject: true, isolatedProject: false,
    } },
} as const;

/** Registered frozen execution mode. */
export type ExecutionMode = keyof typeof executionDefinitions;

/** Process selection for new execution side effects. */
export type ExecutionSelection = ExecutionMode | "disabled" | readonly ExecutionMode[];

/**
 * Resolves the modes admitted by the process configuration.
 * @param mode - Explicit mode or registration of all supported adapters.
 * @returns The enabled selection consumed by application composition.
 */
export function configuredExecutionModes(
    mode: ExecutionMode | "disabled" | "registered",
): ExecutionSelection
{
    return mode === "registered" ? ["docker", "tart", "hyperv"] : mode;
}

/**
 * Checks whether an untrusted frozen mode names a registered execution path.
 * @param mode - Runtime value loaded from the immutable plan.
 * @returns Whether a provider adapter is registered for this mode.
 */
export function isExecutionMode(mode: unknown): mode is ExecutionMode
{
    return typeof mode === "string" && Object.hasOwn(executionDefinitions, mode);
}

/**
 * Checks whether new side effects may use the selected execution mode.
 * @param selection - Configured modes, or undefined for an unrestricted catalog preview.
 * @param mode - Mode recorded in the frozen plan.
 * @returns Whether new provisioning effects are enabled.
 */
export function executionEnabled(
    selection: ExecutionSelection | undefined,
    mode: unknown,
): boolean
{
    // Catalog previews include registered providers even when execution is disabled.
    if (selection === undefined)
    {
        return true;
    }
    if (!isExecutionMode(mode))
    {
        return false;
    }
    return selection === mode || (Array.isArray(selection) && selection.includes(mode));
}
