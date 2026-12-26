import type {
    EngineDeploymentView,
    EngineInstallOption,
    EngineRetirement,
    HostInventorySnapshot,
    MachineEngines,
    MachineEngineInstance,
    VmEngineSetupView,
} from "@hitchlet/contracts/admin";

/** Provider of a managed or discovered engine. */
type Provider = MachineEngineInstance["provider"];

/** Verified execution scope from Inventory. */
export type EngineInventoryNode =
{
    /** Inventory Node identity. */
    readonly id: string;
    /** Node display name. */
    readonly name: string;
    /** Native daemon identity or native Runtime namespace. */
    readonly nativeId: string;
    /** Current storage selection shared by Nodes of the same Engine. */
    readonly storage?: MachineEngineInstance["nodes"][number]["storage"];
    /** Stable execution scope from the ledger. */
    readonly runtimeId: string;
    /** Backend for the execution scope. */
    readonly provider: Provider;
    /** Last reported native version. */
    readonly version: string | null;
    /** Whether the verified connection is currently attached. */
    readonly enabled: boolean;
    /** Whether the connection is verified against this machine’s device. */
    readonly overDevice: boolean;
    /** Whether Hitchlet owns the native installation. */
    readonly installed: boolean;
    /** Whether native removal has a known scope. */
    readonly canUninstall: boolean;
    /** Current or completed operation for this scope. */
    readonly retirement: EngineRetirement | null;
};

/** Observations and saved operations for the selected OS. */
type EngineInventoryFacts =
{
    /** Stable machine identity. */
    readonly machineId: string;
    /** Most recent authenticated device report. */
    readonly snapshot: HostInventorySnapshot | undefined;
    /** Existing verified scopes owned by this OS. */
    readonly nodes: readonly EngineInventoryNode[];
    /** Supported Docker installation and its durable receipt. */
    readonly docker: EngineDeploymentView;
    /** Supported VM installation and its durable receipt. */
    readonly vm: VmEngineSetupView;
    /** Supported installers and their availability as decided by the adapters. */
    readonly installOptions: readonly EngineInstallOption[];
    /** Locally discovered VM installation that can be taken into management. */
    readonly discoveredVm: VmEngineSetupView["provider"];
    /** Whether the device supports attaching a discovered daemon. */
    readonly dockerReachable: boolean;
};

const names: Readonly<Record<Provider, string>> = { docker: "Docker", hyperv: "Hyper-V", tart: "Tart" };

/**
 * Joins native discovery and registered execution scopes by their proven identities.
 * @param facts - Current device, provider and ledger facts.
 * @returns Engine instances, available installation choices and durable operations.
 */
export function projectMachineEngines(facts: EngineInventoryFacts): MachineEngines
{
    const rows: Map<string, MachineEngineInstance> = new Map<string, MachineEngineInstance>();
    const docker: NonNullable<HostInventorySnapshot["dockerEngines"]> = facts.snapshot?.dockerEngines ?? [];
    for (const engine of docker)
    {
        const id: string = "docker:" + engine.nativeId;
        rows.set(id, {
            id, provider: "docker", name: engine.source, version: engine.version,
            nativeId: engine.nativeId, state: "discovered", scope: "instance",
            canAdopt: facts.dockerReachable && engine.containerOS !== "windows", canUninstall: false, nodes: [], retirement: null,
        });
    }
    for (const node of facts.nodes)
    {
        // Hyper-V is a single Windows role on a verified device. An unverified or
        // independently configured VM namespace remains its own execution scope.
        const localRole: boolean = node.provider === "hyperv" && node.overDevice && facts.snapshot?.os === "windows";
        const localTart: boolean = node.provider === "tart" && node.overDevice &&
            (node.installed || node.id === facts.vm.operation?.nodeId);
        const id: string = node.provider === "docker" ? "docker:" + node.nativeId
            : localRole || localTart ? node.provider + ":" + facts.machineId
                : node.provider + ":runtime:" + node.runtimeId;
        const before: MachineEngineInstance | undefined = rows.get(id);
        if (!before && !node.enabled && node.retirement?.disposition === "detached")
        {
            continue;
        }
        const linked: MachineEngineInstance["nodes"] = [...(before?.nodes ?? []), { id: node.id, name: node.name, active: node.enabled, runtimeId: node.runtimeId, storage: node.storage ?? null }];
        const active: boolean = node.enabled || before?.state === "managed" || before?.state === "attached";
        const removed: boolean = node.retirement?.disposition === "removed";
        const discovered: boolean = !removed && before?.state === "discovered";
        rows.set(id, {
            id, provider: node.provider, name: before?.name ?? names[node.provider],
            version: before?.version ?? node.version,
            nativeId: node.provider === "docker" ? node.nativeId : null,
            state: active ? (node.installed || before?.state === "managed" ? "managed" : "attached")
                : discovered ? "discovered" : "detached",
            scope: node.provider === "docker" || localRole || localTart ? "instance" : "runtime",
            canAdopt: Boolean(!active && discovered && before?.canAdopt),
            canUninstall: linked.filter((entry: MachineEngineInstance["nodes"][number]): boolean => entry.active).length === 1 && (node.canUninstall || before?.canUninstall === true),
            nodes: linked,
            retirement: node.retirement ?? before?.retirement ?? null,
        });
    }

    const vmProvider: VmEngineSetupView["provider"] = facts.discoveredVm;
    if (vmProvider)
    {
        const id: string = vmProvider + ":" + facts.machineId;
        rows.set(id, {
            id, provider: vmProvider, name: names[vmProvider], version: null,
            nativeId: null, state: "discovered", scope: "instance",
            canAdopt: true, canUninstall: false, nodes: [], retirement: null,
        });
    }

    return {
        installOptions: [...facts.installOptions],
        docker: { operation: facts.docker.operation },
        vm: { operation: facts.vm.operation },
        instances: [...rows.values()],
    };
}
