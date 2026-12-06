import type { AcceptedAcquireRequestSchema } from "@hitchlet/contracts";

/** Simulator mode registration with its exact provider and environment types. */
interface SimulatorExecutionDefinition
{
    /** Provider family used by simulator execution. */
    readonly provider: "portainer";
    /** Environment kind accepted by simulator execution. */
    readonly kind: "container";
}

/** Portainer mode registration with its exact provider and environment types. */
interface PortainerExecutionDefinition
{
    /** Provider family used by container execution. */
    readonly provider: "portainer";
    /** Environment kind accepted by container execution. */
    readonly kind: "container";
}

/** Tart mode registration with its exact provider and environment types. */
interface TartExecutionDefinition
{
    /** Provider family used by Tart execution. */
    readonly provider: "tart";
    /** Environment kind accepted by Tart execution. */
    readonly kind: "vm";
}

/** Hyper-V mode registration with its exact provider and environment types. */
interface HypervExecutionDefinition
{
    /** Provider family used by Hyper-V execution. */
    readonly provider: "hyperv";
    /** Environment kind accepted by Hyper-V execution. */
    readonly kind: "vm";
}

/** Complete set of backend execution modes supported by this application. */
interface ExecutionDefinitions
{
    /** Deterministic local provider used by isolated tests. */
    readonly simulator: SimulatorExecutionDefinition;
    /** Portainer backed container execution. */
    readonly portainer: PortainerExecutionDefinition;
    /** Tart backed virtual machine execution. */
    readonly tart: TartExecutionDefinition;
    /** Hyper-V backed virtual machine execution. */
    readonly hyperv: HypervExecutionDefinition;
}

/** Registered execution paths and their accepted environment kinds. */
export const executionDefinitions: ExecutionDefinitions = {
    simulator: { provider: "portainer", kind: "container" },
    portainer: { provider: "portainer", kind: "container" },
    tart: { provider: "tart", kind: "vm" },
    hyperv: { provider: "hyperv", kind: "vm" },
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
    return mode === "registered" ? ["portainer", "tart", "hyperv"] : mode;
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
 * @param selection - Configured modes, or undefined for legacy direct compositions.
 * @param mode - Mode recorded in the frozen plan.
 * @returns Whether new provisioning effects are enabled.
 */
export function executionEnabled(
    selection: ExecutionSelection | undefined,
    mode: unknown,
): boolean
{
    // Undefined preserves existing direct test/service composition behaviour.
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

/**
 * Explains whether a consumer contract can use a registered provider family.
 * @param provider - Provider family recorded for the candidate.
 * @param contract - Normalized and authorized consumer request.
 * @param guestOs - Optional requested guest operating system.
 * @returns A stable incompatibility reason, or null when the request is supported.
 */
export function environmentContractReason(
    provider: unknown,
    contract: ReturnType<typeof AcceptedAcquireRequestSchema.parse>,
    guestOs?: unknown,
): string | null
{
    let definition: (typeof executionDefinitions)[ExecutionMode] | undefined;
    const registered: readonly (typeof executionDefinitions)[ExecutionMode][] = Object.values(executionDefinitions);
    for (const item of registered)
    {
        if (item.provider === provider)
        {
            definition = item;
            break;
        }
    }
    if (!definition || definition.kind !== contract.kind)
    {
        return "environment_kind_unsupported";
    }
    if (
        typeof guestOs === "string" &&
        (
            (provider === "tart" && !["macos", "linux"].includes(guestOs)) ||
            (provider === "portainer" && guestOs !== "linux") ||
            (provider === "hyperv" && !["windows", "linux"].includes(guestOs))
        )
    )
    {
        return "guest_os_unsupported";
    }
    if (
        (provider === "tart" || provider === "hyperv") &&
        (
            contract.resources.request.cpuMillis % 1000 !== 0 ||
            contract.resources.isolation !== "virtual_machine" ||
            contract.resources.scratchEnforcement !== "best_effort" ||
            contract.access.protocol !== "ssh" ||
            contract.storage.length > 0
        )
    )
    {
        return provider === "tart" ? "tart_contract_unsupported" : "hyperv_contract_unsupported";
    }
    return null;
}
