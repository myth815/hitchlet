import type { ResourceAmounts } from "@hitchlet/contracts";

/** Registration command for a disabled machine and a verified Provider connection. */
export interface RegisterInventoryNode
{
    /** Name assigned to the Node. */
    readonly name: string;
    /** Existing physical machine. */
    readonly machineId: string;
    /** Current verified Provider connection. */
    readonly connectionId: string;
    /** When deploying from an enrolled OS, native identity observed on that exact target. */
    readonly expectedNativeId?: string;
    /** Stable management identity for an engine deployment on an enrolled host. */
    readonly expectedHostIdentity?: string;
    /** Operator who will receive access to the registered Node. */
    readonly operatorId: string;
}

/** Verified, Provider-neutral hardware facts. */
export interface RegistrationHardware
{
    /** Node platform verified by the Provider. */
    readonly platform: string;
    /** Node architecture in contract notation. */
    readonly architecture: string;
    /** Provider-reported logical CPU count. */
    readonly cpuCount: number;
    /** Provider-reported memory size in bytes. */
    readonly memoryBytes: number;
    /** Unmanaged workloads found during discovery. */
    readonly unmanagedWorkloads: number;
}

/** Physical host and selected runtime facts used by the Inventory registration. */
export interface NodeRegistrationTarget
{
    /** Observed physical machine revision. */
    readonly machineVersion: number;
    /** Configured host operating system. */
    readonly hostOs: string;
    /** Configured host architecture. */
    readonly architecture: string;
    /** Physical pool supporting the Node. */
    readonly poolId: string;
    /** Observed pool revision. */
    readonly poolVersion: number;
    /** Configured physical host capacity. */
    readonly capacity: ResourceAmounts;
    /** Provider family selected by the operator. */
    readonly provider: "docker" | "tart" | "hyperv";
    /** Observed connection version. */
    readonly connectionVersion: number;
    /** Verified immutable connection revision. */
    readonly connectionRevisionId: string;
    /** Runtime namespace identified by that revision. */
    readonly runtimeIdentityId: string;
    /** Native namespace reported by the Provider. */
    readonly nativeId: string;
    /** Endpoint referenced by the registered Node. */
    readonly providerEndpointId: string;
    /** Authenticated hardware facts when the Provider could verify them. */
    readonly hardware: RegistrationHardware | null;
}

/** Operator authorization read before preparing registration. */
export interface NodeRegistrationOperator
{
    /** Current operator version used for the atomic grant. */
    readonly version: number;
    /** Current authorization document. */
    readonly authorization: Readonly<Record<string, unknown>>;
}

/** Persistence intent for one qualified, disabled Node. */
export interface NodeRegistrationDecision
{
    /** New Node identity. */
    readonly id: string;
    /** Registration command. */
    readonly request: RegisterInventoryNode;
    /** Exact placement and connection facts approved by Inventory. */
    readonly target: NodeRegistrationTarget;
    /** Operator authorization revision used by the decision. */
    readonly operatorVersion: number;
    /** Revised grant, or null when the operator already has access to all nodes. */
    readonly nodeAuthorization: Readonly<Record<string, unknown>> | null;
    /** Persistent hold for the unmanaged workloads observed during registration. */
    readonly holdReason: string | null;
    /** Provider endpoint and dispatch configuration for initial registration. */
    readonly config: Readonly<Record<string, unknown>>;
    /** Timestamp assigned to the registration and its associated writes. */
    readonly now: number;
}

/** Persistence operations for preparing and atomically recording a Node. */
export interface NodeRegistrationStore
{
    /**
     * Reads the configured host and Provider target.
     * @param request - Registration request naming the target.
     * @returns Candidate facts when the disabled host and verified revision exist.
     */
    registrationTarget(request: RegisterInventoryNode): Promise<NodeRegistrationTarget | undefined>;

    /**
     * Reads the current operator authorization.
     * @param operatorId - Owner of the registration request.
     * @returns Authorization facts when the operator is active.
     */
    registrationOperator(operatorId: string): Promise<NodeRegistrationOperator | undefined>;

    /**
     * Commits the disabled Node, its Hold and the operator grant under one write lock.
     * @param decision - Registration facts and the authorized companion writes.
     */
    commitRegistration(decision: NodeRegistrationDecision): Promise<void>;
}

/** Shape of the successful registration reply. */
export interface RegisteredInventoryNode
{
    /** New Node ID. */
    readonly id: string;
    /** Physical host that owns the Node. */
    readonly machineId: string;
    /** Verified connection selected for registration. */
    readonly connectionId: string;
    /** New nodes require separate qualification before admission. */
    readonly admission: "disabled";
    /** A new Node does not yet have its own runtime observation. */
    readonly observedHealth: "unknown";
    /** Initial capability state. */
    readonly capabilities: Readonly<{
        /** Device qualification is always separate from registration. */
        verified: false;
    }>;
    /** Receipt marker for current registration. */
    readonly offline: false;
}

/** Verifies Node registration and produces its authority, grant and hold decisions. */
export class InventoryNodeRegistration
{
    /**
     * Connects Inventory to persisted revisions and Capacity's hardware check.
     * @param store - Registration read and write port.
     * @param fitsBudget - Checks the configured capacity against observed hardware.
     * @param now - Controller clock.
     * @param nextId - Allocates the normally generated Node identifier.
     */
    public constructor(
        private readonly store: NodeRegistrationStore,
        private readonly fitsBudget: (budget: ResourceAmounts, hardware: RegistrationHardware) => boolean,
        private readonly now: () => number,
        private readonly nextId: () => string,
    )
    {}

    /**
     * Registers a disabled Node from a known machine and verified Provider.
     * @param request - Requested host, endpoint, operator and display name.
     * @returns The registered Node, still awaiting capability attestation.
     */
    public async register(request: RegisterInventoryNode): Promise<RegisteredInventoryNode>
    {
        const target: NodeRegistrationTarget | undefined = await this.store.registrationTarget(request);
        if (!target)
        {
            throw new RangeError("Node requires a registered machine and verified connection revision");
        }
        if (request.expectedNativeId !== undefined && request.expectedNativeId !== target.nativeId)
        {
            throw new RangeError("Verified connection does not belong to the Engine on the selected host");
        }
        const hardware: RegistrationHardware | null = target.hardware;
        // Registration reserves no capacity. For device-bound engines, the
        // machine and the runtime may report different amounts of usable
        // memory. Capacity is checked when the new node is qualified.
        const budget: ResourceAmounts = target.provider === "docker" || request.expectedHostIdentity !== undefined
            ? { cpuMillis: 0, memoryMiB: 0, scratchMiB: 0 }
            : target.capacity;
        if (!hardware || !this.supportsTarget(target, hardware) || !this.fitsBudget(budget, hardware))
        {
            throw new RangeError(this.hardwareFailure(target.provider));
        }
        const operator: NodeRegistrationOperator | undefined = await this.store.registrationOperator(request.operatorId);
        if (!operator)
        {
            throw new RangeError("Active node registering operator not found");
        }
        const id: string = this.nextId();
        await this.store.commitRegistration({
            id,
            request,
            target,
            operatorVersion: operator.version,
            nodeAuthorization: this.grantAccess(operator.authorization, id),
            holdReason: hardware.unmanagedWorkloads > 0
                ? `${hardware.unmanagedWorkloads} unowned Docker containers observed`
                : null,
            config: {
                providerEndpointId: target.providerEndpointId,
                ...(target.provider === "docker" ? {} : { executionMode: target.provider }),
            },
            now: this.now(),
        });
        return {
            id,
            machineId: request.machineId,
            connectionId: request.connectionId,
            admission: "disabled",
            observedHealth: "unknown",
            capabilities: { verified: false },
            offline: false,
        };
    }

    /**
     * Checks that the machine can host the authenticated Provider.
     * @param target - Configured host platform and Provider.
     * @param hardware - Native Provider platform and architecture.
     * @returns Whether the Provider can run on the configured machine.
     */
    private supportsTarget(target: NodeRegistrationTarget, hardware: RegistrationHardware): boolean
    {
        if (hardware.architecture !== target.architecture)
        {
            return false;
        }
        if (target.provider === "tart")
        {
            return target.hostOs === "macos" && hardware.platform === "macos" && target.architecture === "arm64";
        }
        if (target.provider === "hyperv")
        {
            return target.hostOs === "windows" && hardware.platform === "windows" && target.architecture === "amd64";
        }
        // Docker may be connected through a VM; its Engine still needs to be Linux.
        return hardware.platform === "linux";
    }

    /**
     * Produces the operator grant associated with the new Node.
     * @param authorization - Original authorization at the observed operator version.
     * @param nodeId - Node ID authorized by this registration.
     * @returns Updated authorization, or null for an existing unrestricted grant.
     */
    private grantAccess(authorization: Readonly<Record<string, unknown>>, nodeId: string): Readonly<Record<string, unknown>> | null
    {
        const prior: unknown = authorization.nodeIds;
        if (prior === "all")
        {
            return null;
        }
        if (!Array.isArray(prior) || prior.some((value: unknown): boolean => typeof value !== "string"))
        {
            throw new TypeError("Operator node authorization is invalid");
        }
        return { ...authorization, nodeIds: [...new Set<string>([...prior, nodeId])] };
    }

    /**
     * Returns the existing user-facing qualification reason for a Provider.
     * @param provider - Provider requested by the registration.
     * @returns A message naming the expected hardware and platform.
     */
    private hardwareFailure(provider: NodeRegistrationTarget["provider"]): string
    {
        switch (provider)
        {
            case "tart":
                return "Tart machine budget must fit authenticated macOS arm64 host capacity facts; node remains unqualified until manual attestation";
            case "hyperv":
                return "Hyper-V machine budget must fit authenticated Windows amd64 host facts";
            case "docker":
                return "Docker Engine platform or capacity evidence is invalid";
        }
    }
}
