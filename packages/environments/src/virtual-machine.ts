import type {
    IVirtualMachine,
    OwnedResource,
    ProvisionIdentity,
    ProvisionPlan,
} from "@hitchlet/execution-contract";

/** Reconstitutes a VM using the ownership evidence shared by all VM providers. */
export class VirtualMachine implements IVirtualMachine
{
    /** Native guest identifier on the selected engine. */
    public readonly nativeId: string;
    /** Original allocation ownership and generation. */
    public readonly identity: ProvisionIdentity;
    /** Guest operating system promised by the frozen artifact. */
    public readonly guestOs: ProvisionPlan["artifact"]["guestOS"];
    /** Guest architecture promised by the frozen artifact. */
    public readonly architecture: ProvisionPlan["artifact"]["architecture"];
    /** Hash binding the guest to the frozen Environment contract. */
    public readonly contractHash: string;
    /** Last verified native state supplied with the resource. */
    public readonly state: IVirtualMachine["state"];

    /**
      * Binds a native VM to its owning allocation generation.
      * @param resource - Durable resource above the native driver.
      * @param plan - Frozen operation for this guest or its return.
      * @throws {Error} When the resource belongs to another VM allocation.
      */
    public constructor(resource: OwnedResource, plan: ProvisionPlan)
    {
        const actual: ProvisionIdentity = resource.identity;
        const expected: ProvisionIdentity = plan.identity;
        if (
            plan.resources.isolation !== "virtual_machine" ||
            resource.kind !== "vm" ||
            resource.ownership !== "owned" ||
            !resource.id ||
            resource.contractHash !== plan.resolved.contractHash ||
            actual.installationId !== expected.installationId ||
            actual.runtimeIdentityId !== expected.runtimeIdentityId ||
            actual.connectionRevisionId !== expected.connectionRevisionId ||
            actual.allocationId !== expected.allocationId ||
            actual.generation !== expected.generation ||
            actual.purpose !== expected.purpose
        )
        {
            throw new Error("VM owner mismatch for the frozen allocation");
        }
        this.nativeId = resource.id;
        this.identity = { ...actual };
        this.guestOs = plan.artifact.guestOS;
        this.architecture = plan.artifact.architecture;
        this.contractHash = resource.contractHash;
        const state: unknown = resource.details?.state;
        this.state = state === "running" || state === "stopped" || state === "suspended"
            ? state
            : "unknown";
    }
}
