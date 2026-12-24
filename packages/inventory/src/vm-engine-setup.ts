import type {
    PreparedVmRuntime,
    VmEngineAssets,
    VmEngineSetupReceipt,
    VmEngineSetupView,
} from "@hitchlet/contracts/admin";
import type { HyperVRuntimeFacts, TartRuntimeFacts } from "@hitchlet/contracts/internal";

/** Current native runtime binding for one VM provider namespace. */
export interface VmEngineBinding
{
    /** Runtime identity bound to the namespace. */
    readonly runtimeIdentityId: string;
    /** Registered Node identity, when bound. */
    readonly nodeId: string | null;
    /** Machine owning the Node, when bound. */
    readonly machineId: string | null;
    /** Provider connection identity. */
    readonly connectionId: string;
    /** Whether the connection is currently enabled. */
    readonly enabled: boolean;
    /** Whether the previous retirement completed. */
    readonly retired: boolean;
    /** Current connection endpoint reference. */
    readonly endpoint: string;
}

/** Claimed VM engine setup operation and its frozen target facts. */
export interface VmEngineSetupClaim
{
    /** Saved setup receipt. */
    readonly receipt: VmEngineSetupReceipt;
    /** Enrollment to drive, when the host is still enrolled. */
    readonly enrollmentId: string | null;
    /** Machine owning the setup. */
    readonly machineId: string;
    /** Enrolled host identity. */
    readonly hostIdentity: string;
    /** Administrator who accepted the setup. */
    readonly actor: string;
    /** Controller installation identity. */
    readonly installationId: string;
    /** Reserved runtime identity. */
    readonly runtimeIdentityId: string;
    /** Pinned engine assets, when already released. */
    readonly assets?: VmEngineAssets | undefined;
}

/** Identifier for one due VM engine setup operation. */
export interface VmEngineSetupDue
{
    /** Operation identity to claim. */
    readonly id: string;
}

/** Persistence, recovery and binding actions for VM engine setup. */
export interface VmEngineSetupStore
{
    /**
     * Reads the setup option and current operation for one machine.
     * @param machineId - Machine identity.
     * @returns Current setup view.
     */
    read(machineId: string): Promise<VmEngineSetupView>;

    /**
     * Creates or restarts one setup operation on an eligible host.
     * @param machineId - Machine owning the setup.
     * @param actor - Administrator requesting setup.
     * @param now - Current controller time.
     * @param selected - Selected VM provider.
     * @param assets - Optional pinned engine assets.
     * @returns Saved setup receipt, when available.
     */
    start(
        machineId: string,
        actor: string,
        now: number,
        selected: NonNullable<VmEngineSetupView["provider"]>,
        assets?: VmEngineAssets | undefined,
    ): Promise<VmEngineSetupReceipt | null>;

    /**
     * Selects setup operations ready for reconciliation.
     * @param now - Current controller time.
     * @returns Due operation identities in reconciliation order.
     */
    due(now: number): Promise<readonly VmEngineSetupDue[]>;

    /**
     * Claims one due setup operation for a worker owner.
     * @param id - Operation identity.
     * @param owner - Claim token for this reconciliation pass.
     * @param now - Current controller time.
     * @returns Claimed operation facts, or undefined when another worker owns it.
     */
    claim(id: string, owner: string, now: number): Promise<VmEngineSetupClaim | undefined>;

    /**
     * Pins released assets onto a claimed setup operation.
     * @param id - Operation identity.
     * @param owner - Claim token owning the operation.
     * @param assets - Released assets to pin.
     * @returns Whether the assets were pinned.
     */
    pinAssets(id: string, owner: string, assets: VmEngineAssets): Promise<boolean>;

    /**
     * Records whether the prepared runtime is managed by the device.
     * @param id - Operation identity.
     * @param owner - Claim token owning the operation.
     * @param runtimeId - Managed runtime identity, or null when not managed.
     * @returns Whether the runtime ownership was recorded.
     */
    recordManagedRuntime(id: string, owner: string, runtimeId: string | null): Promise<boolean>;

    /**
     * Reads the current verified binding for one native runtime namespace.
     * @param backend - Native VM provider family.
     * @param runtime - Prepared runtime facts.
     * @returns Current binding, when found.
     */
    readBinding(backend: VmEngineSetupReceipt["provider"], runtime: PreparedVmRuntime): Promise<VmEngineBinding | undefined>;

    /**
     * Binds a verified native runtime to an enrolled device transport.
     * @param machineId - Machine owning the setup.
     * @param enrollmentId - Enrolled device identity.
     * @param backend - Native VM provider family.
     * @param runtime - Prepared runtime facts.
     * @param facts - Authenticated runtime facts stored on the revision.
     * @param now - Current controller time.
     * @returns The active binding after the write.
     */
    bindRuntime(
        machineId: string,
        enrollmentId: string,
        backend: VmEngineSetupReceipt["provider"],
        runtime: PreparedVmRuntime,
        facts: HyperVRuntimeFacts | TartRuntimeFacts,
        now: number,
    ): Promise<VmEngineBinding | undefined>;

    /**
     * Records that the device manages the installed VM runtime.
     * @param nodeId - Registered Node identity.
     * @param enrollmentId - Enrolled device identity.
     * @param now - Installation time.
     */
    markManaged(nodeId: string, enrollmentId: string, now: number): Promise<void>;

    /**
     * Commits the setup receipt under the original claim.
     * @param receipt - Latest setup receipt.
     * @param owner - Claim token owning the operation.
     * @param now - Current controller time.
     */
    finish(receipt: VmEngineSetupReceipt, owner: string, now: number): Promise<void>;
}
