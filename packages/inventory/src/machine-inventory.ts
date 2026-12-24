import type { ResourceAmounts } from "@hitchlet/contracts";
import type {
    MachineBudget,
    MachineBudgetUpdate,
    MachineDependencyView,
    MachineUsageMode,
} from "@hitchlet/contracts/admin";

/** Command creating a verified physical machine and its root capacity pool. */
export interface CreateMachineCommand
{
    /** Optional caller-selected machine identity. */
    readonly id?: string | undefined;
    /** Operator-visible machine name. */
    readonly name: string;
    /** Configured host operating system. */
    readonly hostOs: "linux" | "windows" | "macos";
    /** Configured host processor architecture. */
    readonly architecture: "amd64" | "arm64";
    /** Conservative physical capacity envelope. */
    readonly capacity: ResourceAmounts;
    /** Administrator owning the new machine. */
    readonly operatorId: string;
}

/** Receipt returned after creating a disabled machine. */
export interface MachineReceipt
{
    /** New machine identity. */
    readonly id: string;
    /** New root capacity pool identity. */
    readonly poolId: string;
    /** New machines require separate qualification. */
    readonly admission: "disabled";
    /** Power state is not observed until an authenticated report arrives. */
    readonly observedPower: "unknown";
    /** Creation is a local durable change, not a provider call. */
    readonly offline: false;
    /** Configured capacity accepted for the root pool. */
    readonly capacity: ResourceAmounts;
}

/** Receipt returned after renaming a machine display alias. */
export interface MachineRenameReceipt
{
    /** Renamed machine identity. */
    readonly machineId: string;
    /** New display name. */
    readonly name: string;
}

/** Receipt returned after changing a machine usage mode. */
export interface MachineUsageModeReceipt
{
    /** Updated machine identity. */
    readonly machineId: string;
    /** Updated usage mode. */
    readonly usageMode: MachineUsageMode;
}

/** Versioned budget update for one machine root pool. */
export interface MachineBudgetCommand extends MachineBudgetUpdate
{
    /** Machine whose budget is updated. */
    readonly machineId: string;
    /** Administrator making the change. */
    readonly operatorId: string;
    /** Request identity recorded in the audit trail. */
    readonly requestId: string;
}

/** Receipt returned after changing a machine budget. */
export interface MachineBudgetReceipt
{
    /** Updated machine identity. */
    readonly machineId: string;
    /** New machine compare-and-swap version. */
    readonly version: number;
    /** Updated system reserve. */
    readonly systemReserve: ResourceAmounts;
    /** Updated declared machine budget. */
    readonly budget: MachineBudget;
}

/** Platform network deny revision currently bound to the installation. */
export interface PlatformNetworkDenyView
{
    /** Immutable deny revision identity. */
    readonly revisionId: string;
    /** Monotonic revision number. */
    readonly revision: number;
    /** Management deny rules in contract form. */
    readonly managementDenyRules: readonly unknown[];
    /** Reason recorded when the revision was created. */
    readonly reason: string;
}

/** Installation metadata exposed to the administrator view. */
export interface AdminInstallationView
{
    /** Stable installation identity. */
    readonly installationId: string;
    /** Current controller epoch. */
    readonly controllerEpoch: number;
    /** Current platform network deny revision, when configured. */
    readonly platformNetworkDeny: PlatformNetworkDenyView | null;
}

/** Persistence actions for machines, budgets and installation metadata. */
export interface MachineInventoryStore
{
    /**
     * Creates a disabled machine with one root capacity pool.
     * @param input - Machine identity, platform, capacity and owner.
     * @returns The created machine receipt.
     */
    createMachine(input: CreateMachineCommand): Promise<MachineReceipt>;

    /**
     * Changes a machine display alias without changing its operational version.
     * @param machineId - Machine identity.
     * @param name - New display name.
     * @returns The renamed machine, when it exists.
     */
    renameMachine(machineId: string, name: string): Promise<MachineRenameReceipt | undefined>;

    /**
     * Changes how an existing machine is used by workloads.
     * @param machineId - Machine identity.
     * @param usageMode - Requested shared or dedicated mode.
     * @returns The updated machine, when it exists and is local.
     */
    setMachineUsageMode(machineId: string, usageMode: MachineUsageMode): Promise<MachineUsageModeReceipt | undefined>;

    /**
     * Lists machines with their dependency trees and current admission facts.
     * @returns All non-archived machine dependency views.
     */
    listMachineDependencies(): Promise<readonly MachineDependencyView[]>;

    /**
     * Checks and updates the conservative budget of one machine.
     * @param input - Expected version, reserve, budget and audit identity.
     * @returns The committed budget receipt.
     */
    updateBudget(input: MachineBudgetCommand): Promise<MachineBudgetReceipt>;

    /**
     * Reads installation and platform deny metadata.
     * @returns Installation view, when initialized.
     */
    getInstallation(): Promise<AdminInstallationView | undefined>;
}
