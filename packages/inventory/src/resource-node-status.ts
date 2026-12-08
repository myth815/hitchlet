import {
    resourceNodeStatus,
    type IResourceNode,
    type ResourceNodeStatus,
} from "@hitchlet/contracts";
import type { EngineDeploymentReceipt } from "@hitchlet/contracts/admin";

/** Committed host power evidence and the freshness of its authenticated observation. */
export interface HostNodeFacts
{
    /** Phase already recorded by the power lifecycle. */
    readonly powerLifecycle: string;
    /** Last recorded power observation. */
    readonly observedPower: string;
    /** Whether an authenticated host observation is current. */
    readonly observationFresh: boolean;
    /** A fresh observation from the verified Hyper-V runtime on this Windows host. */
    readonly localHyperVOnline?: boolean;
}

/** Host power status owns no admission or workload policy. */
export class HostResourceNode implements IResourceNode
{
    /**
     * Receives the evidence for a single registered host.
     * @param facts - The committed power facts and observation freshness.
     */
    public constructor(private readonly facts: HostNodeFacts)
    {}

    /**
     * Interprets the host's power phase and observed power.
     * @returns The host's current authoritative resource status.
     */
    public status(): ResourceNodeStatus
    {
        const { powerLifecycle, observedPower, observationFresh }: HostNodeFacts = this.facts;
        if (powerLifecycle === "waking")
        {
            return resourceNodeStatus("host", "starting");
        }
        if (powerLifecycle === "draining")
        {
            return resourceNodeStatus("host", "draining");
        }
        if (powerLifecycle === "shutdown_requested")
        {
            return resourceNodeStatus("host", "shutting_down");
        }
        if (powerLifecycle === "off_expected")
        {
            return resourceNodeStatus("host", "shutdown_unconfirmed");
        }
        if (observedPower === "off")
        {
            return resourceNodeStatus("host", "powered_off");
        }
        if (observationFresh && observedPower === "sleeping")
        {
            return resourceNodeStatus("host", "sleeping");
        }
        if ((observationFresh && observedPower === "on") || this.facts.localHyperVOnline)
        {
            return resourceNodeStatus("host", "running");
        }
        return resourceNodeStatus("host", "awaiting_confirmation");
    }
}

/** Running evidence scoped to one proven engine and its owning OS. */
export interface EngineNodeFacts
{
    /** Whether the connection is bound to the registered engine identity. */
    readonly connectionVerified: boolean;
    /** Observation normalized for freshness by Inventory. */
    readonly health: "healthy" | "degraded" | "unknown" | "lost";
    /** Current status of the OS on which this engine runs. */
    readonly owner: ResourceNodeStatus | undefined;
}

/** Interprets observations common to native virtual machine and Docker engines. */
abstract class EngineResourceNode implements IResourceNode
{
    /**
     * Captures the facts shared by both engine domains.
     * @param kind - The type of native engine.
     * @param facts - The binding, health, and OS evidence for this engine.
     */
    protected constructor(
        private readonly kind: "vm_engine" | "docker_engine",
        private readonly facts: EngineNodeFacts,
    )
    {}

    /**
     * Applies owning OS and binding facts to one engine.
     * @returns Authoritative status for the selected engine.
     */
    public status(): ResourceNodeStatus
    {
        const owner: ResourceNodeStatus["phase"] | undefined = this.facts.owner?.phase;
        if (owner === "released")
        {
            return resourceNodeStatus(this.kind, "owner_released");
        }
        if (owner === "stopped" || owner === "powered_off" || owner === "sleeping")
        {
            return resourceNodeStatus(this.kind, "owner_stopped");
        }
        if (owner === "draining")
        {
            return resourceNodeStatus(this.kind, "owner_draining");
        }
        if (owner === "return_pending" || owner === "reclaiming" || owner === "cleanup_blocked")
        {
            return resourceNodeStatus(this.kind, "owner_reclaiming");
        }
        const deployment: ResourceNodeStatus | undefined = this.deploymentStatus();
        if (deployment)
        {
            return deployment;
        }
        if (this.facts.health === "lost" || this.facts.health === "degraded")
        {
            // Existing probes use degraded for transport as well as configuration failures.
            return resourceNodeStatus(this.kind, "awaiting_confirmation");
        }
        if (!this.facts.connectionVerified)
        {
            return resourceNodeStatus(this.kind, "verifying_connection");
        }
        if (this.facts.health === "healthy")
        {
            return resourceNodeStatus(this.kind, "running");
        }
        return resourceNodeStatus(this.kind, "awaiting_confirmation");
    }

    /**
     * Interprets any deployment evidence delegated to the engine subtype.
     * @returns A definite deployment phase, when applicable.
     */
    protected abstract deploymentStatus(): ResourceNodeStatus | undefined;
}

/** VM engines currently use discovery and observation for their native lifecycle. */
export class VirtualMachineEngineResourceNode extends EngineResourceNode
{
    /**
     * Captures the VM engine binding and observations.
     * @param facts - Inventory evidence for the VM engine.
     */
    public constructor(facts: EngineNodeFacts)
    {
        super("vm_engine", facts);
    }

    /**
     * Leaves status to existing discovery and native observation.
     * @returns Undefined because VM engines lack a deployment receipt.
     */
    protected deploymentStatus(): undefined
    {
        return undefined;
    }
}

/** Docker Engine additionally interprets its durable install receipt. */
export class DockerEngineResourceNode extends EngineResourceNode
{
    /**
     * Captures the Docker binding and the receipt for this engine.
     * @param facts - Inventory evidence for the Docker Engine.
     * @param deployment - Current durable deployment phase, when it applies.
     */
    public constructor(
        facts: EngineNodeFacts,
        private readonly deployment?: EngineDeploymentReceipt["phase"],
    )
    {
        super("docker_engine", facts);
    }

    /**
     * Uses the recorded deployment before interpreting observations.
     * @returns The install, verification or failure phase when recorded.
     */
    protected deploymentStatus(): ResourceNodeStatus | undefined
    {
        switch (this.deployment)
        {
            case "running":
                return resourceNodeStatus("docker_engine", "deploying");
            case "awaiting_connection":
                return resourceNodeStatus("docker_engine", "verifying_connection");
            case "failed":
                return resourceNodeStatus("docker_engine", "failed");
            default:
                return undefined;
        }
    }
}
